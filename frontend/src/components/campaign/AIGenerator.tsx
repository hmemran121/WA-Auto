import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
    Sparkles, ChevronDown, Users, User, Wand2, MessageSquare, Send, Clock, Loader2, CheckCircle, X, Settings2, Plus,
    Calendar, Gauge, ShieldCheck, Rocket, Smartphone, Braces, RefreshCw, Copy,
} from 'lucide-react';
import { Contact, Group } from './types';
import PremiumSelect from '../common/PremiumSelect';
import PremiumDateTimePicker from '../common/PremiumDateTimePicker';
import { generateDynamicMessage } from '../../services/aiService';
import { Socket } from 'socket.io-client';
import { isCurrentlyInsideActiveWindow } from '../common/windowUtils';
import { apiFetch } from '../../services/apiClient';
import CampaignAudienceOptions, { CampaignPolicyOverride } from './CampaignAudienceOptions';
import { StepCard, Seg, Switch } from './CampaignFormUi';
import RecurrencePicker, { describeRule } from './RecurrencePicker';
import BestTimeHint from './BestTimeHint';
import CampaignPlanPanel from './CampaignPlanPanel';
import type { RecurrenceRule } from './types';

interface AIGeneratorProps {
    showAiPanel: boolean;
    setShowAiPanel: (show: boolean) => void;
    /** Inside the Campaign page tabs: no own collapsible header (the page shows the section title). */
    embedded?: boolean;
    contacts: Contact[];
    groups: Group[];
    isConnected: boolean;
    socket: Socket | null;
}

const TONES = ['Friendly', 'Professional', 'Exciting', 'Urgent'];
const LANGUAGES = [{ id: 'Bengali', label: 'বাংলা' }, { id: 'English', label: 'English' }, { id: 'Banglish (Bengali in English letters)', label: 'Banglish' }];
const LENGTHS = [{ id: 'short', label: 'Short', hint: 'at most 2 short sentences' }, { id: 'medium', label: 'Medium', hint: 'about 3–4 sentences' }, { id: 'long', label: 'Detailed', hint: 'up to 6 sentences with the key details' }];
const IDEAS = [
    { label: 'New offer', text: 'Announce a limited-time discount on fresh fish this week and invite them to reply to order.' },
    { label: 'Back in stock', text: 'Tell them a popular item (e.g. hilsa) is back in stock and quantities are limited.' },
    { label: 'Festival greeting', text: 'Send a warm festival greeting and mention pre-orders for home delivery are open.' },
    { label: 'Win back', text: 'Reach out to a customer who has not ordered for a while, say we miss them and offer a small welcome-back discount.' },
    { label: 'Thank you', text: 'Thank them for being a loyal customer and ask for quick feedback on their last order.' },
];
const VARS = ['name', 'first_name', 'city', 'company'];

/**
 * Campaign page › New campaign › AI-written: describe the goal, the AI drafts versions, you pick and edit one,
 * then it is sent like any campaign — through the server campaign engine (blocklist, STOP, daily limit, campaign
 * rules, tracking report; keeps going if the browser closes) — now or on a schedule.
 */
const AIGenerator: React.FC<AIGeneratorProps> = ({
    showAiPanel, setShowAiPanel, contacts, groups, isConnected, embedded = false,
}) => {
    // brief + drafts
    const [context, setContext] = useState('');
    const [tone, setTone] = useState('Friendly');
    const [language, setLanguage] = useState('Bengali');
    const [length, setLength] = useState('medium');
    const [drafts, setDrafts] = useState<string[]>([]);
    const [message, setMessage] = useState('');
    const [isGenerating, setIsGenerating] = useState(false);
    // audience
    const [campaignMode, setCampaignMode] = useState<'single' | 'group'>('group');
    const [selectedContactId, setSelectedContactId] = useState('');
    const [selectedGroupId, setSelectedGroupId] = useState('');
    // timing / speed / windows
    const [sendMode, setSendMode] = useState<'now' | 'schedule'>('now');
    const [scheduledAt, setScheduledAt] = useState('');
    const [recurrence, setRecurrence] = useState<RecurrenceRule | null>(null);
    const [showDatePicker, setShowDatePicker] = useState(false);
    const [showJitterOverrides, setShowJitterOverrides] = useState(false);
    const [advancedSpeedMode, setAdvancedSpeedMode] = useState(false);
    const [aiWaitSeconds, setAiWaitSeconds] = useState(30);
    const [customMinDelay, setCustomMinDelay] = useState('');
    const [customMaxDelay, setCustomMaxDelay] = useState('');
    const [campaignWindows, setCampaignWindows] = useState<{ start: string; end: string }[]>([]);
    const [respectExecutionWindows, setRespectExecutionWindows] = useState(true);
    const [showWindowOverrides, setShowWindowOverrides] = useState(false);
    const [activeWindowPicker, setActiveWindowPicker] = useState<{ idx: number; field: 'start' | 'end' } | null>(null);
    const [globalSettings, setGlobalSettings] = useState<any>({});
    // rules + launch
    const [campaignPolicy, setCampaignPolicy] = useState<CampaignPolicyOverride | null>(null);
    const [followupSequenceId, setFollowupSequenceId] = useState<number | null>(null);
    const [campaignName, setCampaignName] = useState('');
    // A/B
    const [abEnabled, setAbEnabled] = useState(false);
    const [variantB, setVariantB] = useState('');
    // smart send-time
    const [bestHour, setBestHour] = useState<number | null>(null);
    const [smartTimeLoading, setSmartTimeLoading] = useState(false);
    // test send
    const [testPhone, setTestPhone] = useState('');
    const [testSending, setTestSending] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
    // AI offer brief
    const [briefLoading, setBriefLoading] = useState(false);

    const [isSending, setIsSending] = useState(false);
    const [isScheduling, setIsScheduling] = useState(false);
    const [done, setDone] = useState<'sent' | 'scheduled' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const editorRef = useRef<HTMLTextAreaElement>(null);

    const open = embedded || showAiPanel;

    useEffect(() => {
        if (!open) return;
        apiFetch('/api/settings').then((r) => r.json()).then((data) => {
            if (!data.success) return;
            const st = data.settings || {};
            setGlobalSettings(st);
            if (st.execution_windows) setCampaignWindows((w) => (w.length ? w : JSON.parse(st.execution_windows)));
            if (st.scheduler_delay_min_ms && st.scheduler_delay_max_ms) {
                const minV = parseInt(st.scheduler_delay_min_ms) / 1000;
                const maxV = parseInt(st.scheduler_delay_max_ms) / 1000;
                setAiWaitSeconds(Math.round((minV + maxV) / 2));
                setCustomMinDelay((v) => v || String(minV));
                setCustomMaxDelay((v) => v || String(maxV));
            }
        }).catch((err) => console.error('Failed to load settings:', err));
    }, [open]);

    const isWindowsActive = respectExecutionWindows && globalSettings.enable_windows !== 'false';
    const isInsideActiveWindow = isWindowsActive
        ? isCurrentlyInsideActiveWindow(campaignWindows, globalSettings.enable_windows, parseInt(globalSettings.timezone_offset || '0', 10))
        : false;
    const formatTime12h = (t: string) => {
        if (!t) return '--:--';
        const [h, m] = t.split(':');
        const hours = parseInt(h);
        return `${hours % 12 || 12}:${m} ${hours >= 12 ? 'PM' : 'AM'}`;
    };

    const targetGroup = groups.find((g: any) => String(g.id) === String(selectedGroupId)) as any;
    const targetContact = contacts.find((c) => String(c.id) === String(selectedContactId));
    const audienceCount = campaignMode === 'single' ? (targetContact ? 1 : 0) : (targetGroup?.contactCount || 0);
    const hasTarget = campaignMode === 'single' ? !!targetContact : !!targetGroup;

    // ── AI drafts ────────────────────────────────────────────────────────────────────────────
    const generate = async () => {
        if (!context.trim()) return;
        setIsGenerating(true); setError(null);
        const who = campaignMode === 'single' && targetContact
            ? targetContact.name
            : 'a customer (write {{name}} exactly where the customer\'s name goes, it is filled in for each person)';
        const len = LENGTHS.find((l) => l.id === length)?.hint || '';
        const versionHint = drafts.length ? ' Write a different version from before (other wording and opening).' : '';
        const raw = await generateDynamicMessage(who, `${context.trim()} Length: ${len}.${versionHint}`, { tone, language });
        // AI sometimes writes {{"name"}} or {{ Name }}: normalise to the exact {{name}} the backend fills in
        const text = raw.replace(/\{\{\s*["'`]?\s*([a-zA-Z_]+)\s*["'`]?\s*\}\}/g, (_m, v: string) => `{{${v.toLowerCase()}}}`);
        setIsGenerating(false);
        if (/^(Could not generate|Failed to generate|Error generating)/.test(text)) { setError(text); return; }
        setDrafts((d) => [text, ...d].slice(0, 4));
        setMessage(text);
    };

    const insertVariable = (v: string) => {
        const el = editorRef.current;
        const token = `{{${v}}}`;
        if (!el) { setMessage((m) => m + token); return; }
        const start = el.selectionStart ?? message.length;
        const end = el.selectionEnd ?? message.length;
        setMessage(message.slice(0, start) + token + message.slice(end));
        requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + token.length, start + token.length); });
    };

    // ── sending ──────────────────────────────────────────────────────────────────────────────
    const delays = () => {
        if (!showJitterOverrides) return { delayMin: undefined, delayMax: undefined };
        if (advancedSpeedMode) {
            return {
                delayMin: customMinDelay ? parseInt(customMinDelay) * 1000 : undefined,
                delayMax: customMaxDelay ? parseInt(customMaxDelay) * 1000 : undefined,
            };
        }
        return { delayMin: Math.max(5000, (aiWaitSeconds - 5) * 1000), delayMax: (aiWaitSeconds + 5) * 1000 };
    };

    const safetyConfirmed = (what: string) => {
        if (globalSettings.enable_jitter !== 'false' && globalSettings.enable_windows !== 'false') return true;
        const missing = [globalSettings.enable_jitter === 'false' && 'Human Jitter', globalSettings.enable_windows === 'false' && 'Safety Windows'].filter(Boolean);
        return confirm(`Warning: these safety features are off in Settings: ${missing.join(', ')}. ${what} now is high risk. Continue?`);
    };

    const finish = (kind: 'sent' | 'scheduled') => {
        setDone(kind);
        setTimeout(() => {
            setDone(null);
            if (!embedded) setShowAiPanel(false);
        }, 2500);
        setMessage(''); setDrafts([]); setContext(''); setCampaignName(''); setScheduledAt(''); setSendMode('now'); setRecurrence(null);
    };

    const sendNow = async () => {
        if (!isConnected || !message.trim() || !hasTarget) return;
        if (!safetyConfirmed('Sending')) return;
        setIsSending(true); setError(null);
        try {
            let targets: any[] = [];
            if (campaignMode === 'single') {
                const c: any = targetContact;
                targets = [{ id: c.id, name: c.name, phone: c.phone, city: c.city, companyName: c.companyName, email: c.email }];
            } else {
                const res = await apiFetch(`/api/groups/${selectedGroupId}/contacts`);
                const rows = await res.json();
                if (!Array.isArray(rows)) throw new Error(rows?.error || 'Could not load the group');
                targets = rows.map((c: any) => ({ id: c.id, name: c.name, phone: c.number, city: c.city, companyName: c.company_name, email: c.email }));
            }
            if (targets.length === 0) throw new Error('This group has no contacts.');
            const res = await apiFetch('/api/campaigns/run-instant', {
                method: 'POST',
                body: JSON.stringify({
                    name: campaignName.trim() || `AI: ${context.trim().slice(0, 60) || 'campaign'}`,
                    targets,
                    text: message,
                    ...delays(),
                    executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                    respectExecutionWindows,
                    policy: campaignPolicy || undefined,
                    followupSequenceId: followupSequenceId || undefined,
                }),
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not start the campaign');
            finish('sent');
        } catch (e: any) { setError(e.message); }
        finally { setIsSending(false); }
    };

    const schedule = async () => {
        if (!message.trim() || !scheduledAt || !hasTarget) return;
        if (!safetyConfirmed('Scheduling')) return;
        const targetObj: any = campaignMode === 'single' ? targetContact : targetGroup;
        let when: Date;
        if (isWindowsActive && !isInsideActiveWindow && /^\d{4}-\d{2}-\d{2}$/.test(scheduledAt)) {
            const [y, m, d] = scheduledAt.split('-').map(Number);
            when = new Date(y, m - 1, d, 0, 0, 0);
        } else when = new Date(scheduledAt);
        const now = new Date();
        // Same adjustment as before: today + past time → start now / in 2 minutes and let the windows decide
        if (isWindowsActive && !isInsideActiveWindow && when <= now) {
            if (when.toDateString() === now.toDateString()) when = new Date(now.getTime() + 1000);
        } else if (when.toDateString() === now.toDateString() && when <= now) {
            when = new Date(now.getTime() + 120000);
        }
        if (Number.isNaN(when.getTime()) || when <= now) { setError('The start time must be in the future.'); return; }

        setIsScheduling(true); setError(null);
        try {
            const res = await apiFetch('/api/campaigns/schedule', {
                method: 'POST',
                body: JSON.stringify({
                    name: campaignName.trim() || `AI: ${context.trim().slice(0, 60) || targetObj.name}`,
                    message,
                    target_type: campaignMode === 'single' ? 'contact' : 'group',
                    target_id: campaignMode === 'single' ? selectedContactId : selectedGroupId,
                    target_name: targetObj.name,
                    scheduled_at: when.toISOString(),
                    total_recipients: campaignMode === 'group' ? targetObj.contactCount || 0 : 1,
                    ...delays(),
                    respectExecutionWindows,
                    executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                    recurrence: recurrence || undefined,
                    policy: campaignPolicy || undefined,
                    followupSequenceId: followupSequenceId || undefined,
                }),
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not schedule the campaign');
            if (data.warning) setError(data.warning);
            finish('scheduled');
        } catch (e: any) { setError(e.message); }
        finally { setIsScheduling(false); }
    };

    // ── smart send-time ──────────────────────────────────────────────────────────────────────
    const useSmartTime = async () => {
        setSmartTimeLoading(true);
        try {
            const res = await apiFetch('/api/campaigns/best-send-time');
            const data = await res.json();
            if (data.success && data.bestHour != null) {
                setBestHour(data.bestHour);
                if (sendMode === 'schedule') {
                    setSendMode('schedule');
                    setScheduledAt((prev) => {
                        const [y, m, d] = prev && !/^\d{4}-\d{2}-\d{2}$/.test(prev) ? new Date(prev).toISOString().slice(0, 10).split('-').map(Number)
                            : new Date().toISOString().slice(0, 10).split('-').map(Number);
                        const hh = String(data.bestHour).padStart(2, '0');
                        const mm = '00';
                        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${hh}:${mm}`;
                    });
                }
            }
        } catch { /* non-fatal */ }
        finally { setSmartTimeLoading(false); }
    };

    // ── test send ─────────────────────────────────────────────────────────────────────────────
    const doTestSend = async () => {
        setTestSending(true); setTestResult(null);
        try {
            const res = await apiFetch('/api/campaigns/test-send', {
                method: 'POST',
                body: JSON.stringify({ phone: testPhone, text: message || context || '(test message)' }),
            });
            const data = await res.json();
            if (data.success) setTestResult({ ok: true, text: `Test message sent to +${testPhone}` });
            else if (data.unconfirmed) setTestResult({ ok: true, text: `Sent to +${testPhone} (no delivery confirmation yet)` });
            else setTestResult({ ok: false, text: data.error || 'Test send failed' });
        } catch (e: any) { setTestResult({ ok: false, text: e.message || 'Test send failed' }); }
        finally { setTestSending(false); }
    };

    // ── AI offer brief ────────────────────────────────────────────────────────────────────────
    const makeOfferBrief = async () => {
        if (!context.trim()) return;
        setBriefLoading(true); setError(null);
        try {
            const res = await apiFetch('/api/ai/offer-brief', { method: 'POST', body: JSON.stringify({ brief: context.trim() }) });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not generate the offer brief');
            setContext(String(data.content || ''));
        } catch (e: any) { setError(e.message); }
        finally { setBriefLoading(false); }
    };

    // ── A/B launch ────────────────────────────────────────────────────────────────────────────
    const launchAB = async () => {
        if (!isConnected || !variantB.trim() || !hasTarget) return;
        if (!safetyConfirmed('A/B sending')) return;
        setIsSending(true); setError(null);
        try {
            let targets: any[] = [];
            if (campaignMode === 'single') {
                const c: any = targetContact;
                targets = [{ id: c.id, name: c.name, phone: c.phone, city: c.city, companyName: c.companyName, email: c.email }];
            } else {
                const res = await apiFetch(`/api/groups/${selectedGroupId}/contacts`);
                const rows = await res.json();
                if (!Array.isArray(rows)) throw new Error(rows?.error || 'Could not load the group');
                targets = rows.map((c: any) => ({ id: c.id, name: c.name, phone: c.number, city: c.city, companyName: c.company_name, email: c.email }));
            }
            if (targets.length === 0) throw new Error('This group has no contacts.');
            const res = await apiFetch('/api/campaigns/ab', {
                method: 'POST',
                body: JSON.stringify({
                    name: campaignName.trim() || `A/B: ${context.trim().slice(0, 60) || 'campaign'}`,
                    targets,
                    variants: [message, variantB],
                    ...delays(),
                    executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                    respectExecutionWindows,
                    policy: campaignPolicy || undefined,
                    followupSequenceId: followupSequenceId || undefined,
                }),
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not start the A/B campaign');
            finish('sent');
        } catch (e: any) { setError(e.message); }
        finally { setIsSending(false); }
    };

    // ── view helpers ─────────────────────────────────────────────────────────────────────────
    const sample: any = targetContact || contacts[0] || { name: 'Rahim Uddin', city: 'Dhaka' };
    const previewText = message
        .replace(/{{\s*(name|first_name|city|company|phone|email)\s*}}/gi, (_m, k: string) => ({
            name: sample.name || '', first_name: (sample.name || '').split(' ')[0], city: sample.city || '',
            company: sample.companyName || '', phone: sample.phone || '', email: sample.email || '',
        } as Record<string, string>)[k.toLowerCase()] ?? '')
        .replace(/{([^{}]+)}/g, (_m, opts: string) => opts.split('|')[0]);
    const globalMin = parseInt(globalSettings.scheduler_delay_min_ms || '15000') / 1000;
    const globalMax = parseInt(globalSettings.scheduler_delay_max_ms || '25000') / 1000;
    const speedText = globalSettings.enable_jitter === 'false' ? 'Speed control off in Settings'
        : !showJitterOverrides ? `${globalMin}–${globalMax}s between messages (Settings)`
            : advancedSpeedMode ? `${customMinDelay || '?'}–${customMaxDelay || '?'}s between messages` : `~${aiWaitSeconds}s between messages`;
    const scheduledLabel = scheduledAt
        ? (isWindowsActive && !isInsideActiveWindow && /^\d{4}-\d{2}-\d{2}$/.test(scheduledAt)
            ? new Date(scheduledAt).toLocaleDateString([], { dateStyle: 'long' })
            : new Date(scheduledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))
        : '';
    const busy = isSending || isScheduling;
    const abLaunch = abEnabled && !!variantB.trim();
    const canLaunch = !!message.trim() && hasTarget && !busy && (abLaunch ? isConnected : (sendMode === 'schedule' ? !!scheduledAt : isConnected));
    const steps = [
        { label: 'Brief', done: !!context.trim() },
        { label: 'Message', done: !!message.trim() },
        { label: 'Audience', done: hasTarget },
        { label: 'Timing', done: sendMode === 'now' || !!scheduledAt },
        { label: 'Rules', done: hasTarget },
    ];
    const chip = (on: boolean) => `px-3 py-1.5 rounded-full text-xs font-bold border transition-colors ${on ? 'border-violet-500 bg-violet-50 text-violet-700' : 'border-gray-200 text-gray-600 hover:border-gray-300'}`;

    return (
        <div className="relative">
            {!embedded && (
                <button onClick={() => setShowAiPanel(!showAiPanel)}
                    className="w-full flex items-center justify-between p-6 mb-4 rounded-3xl bg-white border border-gray-100 shadow-sm">
                    <span className="flex items-center gap-3 font-black text-gray-900"><Sparkles size={20} className="text-violet-500" /> AI-written campaign</span>
                    <ChevronDown size={20} className={`text-gray-400 transition-transform ${showAiPanel ? 'rotate-180' : ''}`} />
                </button>
            )}

            {open && (
                <div className="space-y-5">
                    <ol className="flex items-center gap-2 overflow-x-auto pb-1" aria-label="Campaign steps">
                        {steps.map((s, i) => (
                            <li key={s.label} className="flex items-center gap-2 shrink-0">
                                <span className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold border ${s.done ? 'bg-wa-teal/10 border-wa-teal/30 text-wa-teal' : 'bg-white border-gray-200 text-gray-500'}`}>
                                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] ${s.done ? 'bg-wa-teal text-white' : 'bg-gray-100'}`}>{s.done ? <CheckCircle size={11} /> : i + 1}</span>
                                    {s.label}
                                </span>
                                {i < steps.length - 1 && <span className={`w-6 h-px ${s.done ? 'bg-wa-teal/40' : 'bg-gray-200'}`} />}
                            </li>
                        ))}
                    </ol>

                    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                        <div className="xl:col-span-7 space-y-5">
                            {/* 1. Brief */}
                            <StepCard n={1} title="Tell the AI what you want" desc="Describe the goal; the AI writes the message. You can ask for other versions and edit the one you like." done={steps[0].done}>
                                <div className="flex flex-wrap gap-2" aria-label="Ideas">
                                    {IDEAS.map((i) => (
                                        <button key={i.label} type="button" onClick={() => setContext(i.text)} className={chip(context === i.text)}>{i.label}</button>
                                    ))}
                                </div>
                                <textarea value={context} onChange={(e) => setContext(e.target.value)} rows={3} aria-label="Campaign goal"
                                    placeholder="e.g. Fresh hilsa arrived today; 10% off for orders above 2 kg until Friday. Ask them to reply to order."
                                    className="w-full px-4 py-3 rounded-2xl border border-gray-200 text-sm leading-relaxed focus:outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100 resize-y" />
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                    <div className="space-y-1.5">
                                        <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Language</span>
                                        <div className="flex flex-wrap gap-1.5">{LANGUAGES.map((l) => <button key={l.id} type="button" onClick={() => setLanguage(l.id)} className={chip(language === l.id)}>{l.label}</button>)}</div>
                                    </div>
                                    <div className="space-y-1.5">
                                        <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Tone</span>
                                        <div className="flex flex-wrap gap-1.5">{TONES.map((t) => <button key={t} type="button" onClick={() => setTone(t)} className={chip(tone === t)}>{t}</button>)}</div>
                                    </div>
                                    <div className="space-y-1.5">
                                        <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Length</span>
                                        <div className="flex flex-wrap gap-1.5">{LENGTHS.map((l) => <button key={l.id} type="button" onClick={() => setLength(l.id)} className={chip(length === l.id)}>{l.label}</button>)}</div>
                                    </div>
                                </div>
                                <div className="flex gap-2">
                                    <button type="button" onClick={makeOfferBrief} disabled={briefLoading || !context.trim()}
                                        className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl border border-violet-200 bg-violet-50/60 text-violet-700 text-sm font-bold hover:bg-violet-100 disabled:opacity-40 disabled:cursor-not-allowed transition-all">
                                        {briefLoading ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={15} />} {briefLoading ? 'Building…' : 'Offer brief'}
                                    </button>
                                    <button type="button" onClick={generate} disabled={isGenerating || !context.trim()}
                                        className="flex-1 flex items-center justify-center gap-2 py-3.5 rounded-2xl bg-gradient-to-r from-violet-600 to-fuchsia-600 text-white text-sm font-black shadow-lg shadow-violet-500/25 hover:shadow-violet-500/40 disabled:from-gray-300 disabled:to-gray-300 disabled:shadow-none disabled:cursor-not-allowed transition-all">
                                        {isGenerating ? <><Loader2 size={17} className="animate-spin" /> Writing…</> : drafts.length ? <><RefreshCw size={16} /> Write another version</> : <><Wand2 size={17} /> Write it with AI</>}
                                    </button>
                                </div>
                                {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
                            </StepCard>

                            {/* 2. Message */}
                            <StepCard n={2} title="Message" desc="Pick a version and polish it. {{name}} is filled in for each person." done={steps[1].done}
                                right={drafts.length > 1 ? <span className="text-[11px] font-bold text-gray-400">{drafts.length} versions</span> : undefined}>
                                {drafts.length > 1 && (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="listbox" aria-label="AI versions">
                                        {drafts.map((d, i) => (
                                            <button key={i} role="option" aria-selected={message === d} onClick={() => setMessage(d)}
                                                className={`text-left p-3 rounded-2xl border text-xs leading-relaxed line-clamp-3 transition-all ${message === d ? 'border-violet-400 bg-violet-50/60 ring-2 ring-violet-100 text-gray-800' : 'border-gray-100 bg-gray-50/60 text-gray-600 hover:bg-white hover:border-gray-200'}`}>
                                                <span className="block text-[10px] font-black uppercase tracking-wider text-violet-500 mb-1">Version {drafts.length - i}</span>
                                                {d}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <div className="rounded-2xl border border-gray-200 focus-within:border-wa-teal focus-within:ring-2 focus-within:ring-wa-teal/10 transition-all">
                                    <textarea ref={editorRef} value={message} onChange={(e) => setMessage(e.target.value)} rows={6} aria-label="Message text"
                                        placeholder="The AI's message appears here — or write your own."
                                        className="w-full px-4 py-3 bg-transparent rounded-t-2xl text-sm leading-relaxed text-gray-800 outline-none resize-y" />
                                    <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-t border-gray-100 bg-gray-50/60 rounded-b-2xl">
                                        <Braces size={13} className="text-gray-400" />
                                        {VARS.map((v) => (
                                            <button key={v} type="button" onClick={() => insertVariable(v)}
                                                className="px-2 py-0.5 rounded-md bg-white border border-gray-200 text-[11px] font-semibold text-gray-600 hover:border-wa-teal hover:text-wa-teal">{v}</button>
                                        ))}
                                        {message && (
                                            <button type="button" onClick={() => navigator.clipboard?.writeText(message)} className="ml-2 flex items-center gap-1 text-[11px] font-semibold text-gray-500 hover:text-wa-teal">
                                                <Copy size={11} /> Copy
                                            </button>
                                        )}
                                        <span className="ml-auto text-[11px] text-gray-400 tabular-nums">{message.length} chars</span>
                                    </div>
                                </div>
                            </StepCard>

                            {/* 3. Audience */}
                            <StepCard n={3} title="Audience" desc="One person, or a group (dynamic groups update themselves)." done={steps[2].done}>
                                <Seg label="Audience type" value={campaignMode} onChange={setCampaignMode}
                                    options={[{ id: 'group', label: 'Group', icon: <Users size={15} /> }, { id: 'single', label: 'One contact', icon: <User size={15} /> }]} />
                                {campaignMode === 'single' ? (
                                    <PremiumSelect label="Contact" icon={User} variant="emerald" value={selectedContactId} onChange={setSelectedContactId}
                                        options={contacts.map((c) => ({ value: c.id, label: c.name, description: c.phone }))} />
                                ) : (
                                    <PremiumSelect label="Group" icon={Users} variant="emerald" value={selectedGroupId} onChange={setSelectedGroupId}
                                        options={groups.map((g: any) => ({ value: g.id, label: `${g.name}${g.rules ? ' · dynamic' : ''}`, description: `${g.contactCount || 0} contacts` }))} />
                                )}
                            </StepCard>

                            {/* 4. Timing */}
                            <StepCard n={4} title="Timing & speed" desc="Send now or later. Gaps between messages and sending hours protect the number." done={steps[3].done}>
                                <Seg label="When to send" value={sendMode} onChange={setSendMode}
                                    options={[{ id: 'now', label: 'Send now', icon: <Send size={15} /> }, { id: 'schedule', label: 'Schedule', icon: <Calendar size={15} /> }]} />
                                {sendMode === 'schedule' && (
                                    <button onClick={() => setShowDatePicker(true)} className="w-full flex items-center justify-between px-4 py-3 rounded-2xl border border-gray-200 hover:border-wa-teal text-sm text-left">
                                        <span className={scheduledLabel ? 'font-bold text-gray-800' : 'text-gray-400'}>{scheduledLabel || 'Choose the start date and time'}</span>
                                        <Calendar size={17} className="text-gray-400" />
                                    </button>
                                )}
                                {sendMode === 'schedule' && <BestTimeHint onPick={(v) => setScheduledAt(v)} />}
                                {sendMode === 'schedule' && <RecurrencePicker value={recurrence} onChange={setRecurrence} startAt={scheduledAt} />}
                                <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
                                    <div className="flex items-center justify-between gap-3">
                                        <div className="flex items-center gap-3">
                                            <div className="w-9 h-9 rounded-xl bg-wa-teal/10 text-wa-teal flex items-center justify-center"><Clock size={16} /></div>
                                            <div>
                                                <p className="text-sm font-bold text-gray-800">Sending hours</p>
                                                <p className="text-xs text-gray-500">
                                                    {globalSettings.enable_windows === 'false' ? 'Turned off in Settings — sends at any time'
                                                        : respectExecutionWindows ? (campaignWindows.length ? campaignWindows.map((w) => `${formatTime12h(w.start)}–${formatTime12h(w.end)}`).join(', ') : 'No hours set') : 'Off — sends at any time'}
                                                </p>
                                            </div>
                                        </div>
                                        <Switch on={respectExecutionWindows} onChange={() => setRespectExecutionWindows(!respectExecutionWindows)} label="Sending hours" />
                                    </div>
                                    {respectExecutionWindows && globalSettings.enable_windows !== 'false' && (
                                        <>
                                            <button type="button" onClick={() => setShowWindowOverrides(!showWindowOverrides)} className="text-xs font-bold text-wa-teal hover:underline">
                                                {showWindowOverrides ? 'Hide hours' : 'Change hours for this campaign'}
                                            </button>
                                            {showWindowOverrides && (
                                                <div className="space-y-2">
                                                    {campaignWindows.map((w, idx) => (
                                                        <div key={idx} className="flex items-center gap-2">
                                                            <button onClick={() => setActiveWindowPicker({ idx, field: 'start' })} className="flex-1 px-3 py-2 rounded-xl border border-gray-200 text-sm font-bold text-gray-700 hover:border-wa-teal tabular-nums">{formatTime12h(w.start)}</button>
                                                            <span className="text-xs text-gray-400">to</span>
                                                            <button onClick={() => setActiveWindowPicker({ idx, field: 'end' })} className="flex-1 px-3 py-2 rounded-xl border border-gray-200 text-sm font-bold text-gray-700 hover:border-wa-teal tabular-nums">{formatTime12h(w.end)}</button>
                                                            <button onClick={() => setCampaignWindows(campaignWindows.filter((_, i) => i !== idx))} aria-label="Remove hours" className="p-2 rounded-xl text-gray-400 hover:text-rose-600 hover:bg-rose-50"><X size={14} /></button>
                                                        </div>
                                                    ))}
                                                    <button onClick={() => setCampaignWindows([...campaignWindows, { start: '09:00', end: '18:00' }])}
                                                        className="w-full py-2 rounded-xl border border-dashed border-gray-300 text-xs font-bold text-gray-500 hover:border-wa-teal hover:text-wa-teal flex items-center justify-center gap-1">
                                                        <Plus size={13} /> Add hours
                                                    </button>
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                                <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
                                    <div className="flex items-center justify-between gap-3">
                                        <div className="flex items-center gap-3">
                                            <div className="w-9 h-9 rounded-xl bg-wa-teal/10 text-wa-teal flex items-center justify-center"><Gauge size={16} /></div>
                                            <div>
                                                <p className="text-sm font-bold text-gray-800">Speed</p>
                                                <p className="text-xs text-gray-500">{speedText}</p>
                                            </div>
                                        </div>
                                        {globalSettings.enable_jitter !== 'false' && (
                                            <label className="flex items-center gap-2 text-xs font-bold text-gray-500">
                                                Custom <Switch on={showJitterOverrides} onChange={() => setShowJitterOverrides(!showJitterOverrides)} label="Custom speed" />
                                            </label>
                                        )}
                                    </div>
                                    {showJitterOverrides && globalSettings.enable_jitter !== 'false' && (
                                        <div className="space-y-3">
                                            {!advancedSpeedMode ? (
                                                <div className="space-y-2">
                                                    <div className="flex justify-between text-xs text-gray-500"><span>Faster</span><span className="font-bold text-gray-800 tabular-nums">~{aiWaitSeconds}s</span><span>Safer</span></div>
                                                    <input type="range" min="10" max="120" value={aiWaitSeconds} onChange={(e) => setAiWaitSeconds(Number(e.target.value))}
                                                        aria-label="Average seconds between messages" className="w-full accent-[var(--color-wa-teal)]" />
                                                </div>
                                            ) : (
                                                <div className="grid grid-cols-2 gap-3">
                                                    <label className="space-y-1"><span className="text-[11px] font-bold text-gray-500">Min seconds</span>
                                                        <input type="number" min="5" placeholder="15" value={customMinDelay} onChange={(e) => setCustomMinDelay(e.target.value)} className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm tabular-nums" /></label>
                                                    <label className="space-y-1"><span className="text-[11px] font-bold text-gray-500">Max seconds</span>
                                                        <input type="number" min="6" placeholder="25" value={customMaxDelay} onChange={(e) => setCustomMaxDelay(e.target.value)} className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm tabular-nums" /></label>
                                                </div>
                                            )}
                                            <button onClick={() => setAdvancedSpeedMode(!advancedSpeedMode)} className="flex items-center gap-1 text-xs font-bold text-gray-500 hover:text-wa-teal">
                                                <Settings2 size={12} /> {advancedSpeedMode ? 'Use the simple slider' : 'Set exact min / max'}
                                            </button>
                                        </div>
                                    )}
                                </div>

                                {/* Smart time */}
                                <div className="rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4 space-y-2">
                                    <div className="flex items-center justify-between gap-3">
                                        <div>
                                            <p className="text-sm font-bold text-gray-800">Smart send time</p>
                                            <p className="text-xs text-gray-500">
                                                {bestHour != null
                                                    ? `Best so far: ${bestHour % 12 || 12}:${String(0).padStart(2, '0')} — when most people open your messages.`
                                                    : 'Suggest the hour your audience actually opens messages.'}
                                            </p>
                                        </div>
                                        <button type="button" onClick={useSmartTime} disabled={smartTimeLoading}
                                            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold disabled:opacity-50">
                                            {smartTimeLoading ? <Loader2 size={13} className="animate-spin" /> : <Clock size={13} />} Suggest
                                        </button>
                                    </div>
                                </div>

                                {/* A/B split */}
                                <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
                                    <div className="flex items-center justify-between gap-3">
                                        <div>
                                            <p className="text-sm font-bold text-gray-800">A / B split test</p>
                                            <p className="text-xs text-gray-500">Send two versions to half the audience each; compare which converts.</p>
                                        </div>
                                        <Switch on={abEnabled} onChange={() => { setAbEnabled((v) => !v); if (!variantB) setVariantB(''); }} label="A / B" />
                                    </div>
                                    {abEnabled && (
                                        <div className="space-y-2">
                                            <label className="block space-y-1">
                                                <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Variant B (Variant A is the message above)</span>
                                                <textarea value={variantB} onChange={(e) => setVariantB(e.target.value)} rows={3} aria-label="Variant B message"
                                                    placeholder="A second version to test against the one above."
                                                    className="w-full px-4 py-3 rounded-2xl border border-gray-200 text-sm leading-relaxed focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 resize-y" />
                                            </label>
                                            <p className="text-[11px] text-gray-400">Each person gets exactly one variant (by a stable split); results are compared in the campaign report.</p>
                                        </div>
                                    )}
                                </div>

                                {/* Test send */}
                                <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
                                    <p className="text-sm font-bold text-gray-800">Test to one number</p>
                                    <div className="flex flex-wrap gap-2">
                                        <input type="tel" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="8801XXXXXXXXX" maxLength={15}
                                            aria-label="Test number" className="flex-1 min-w-[12rem] px-3 py-2.5 rounded-xl border border-gray-200 text-sm tabular-nums focus:outline-none focus:border-wa-teal" />
                                        <button type="button" onClick={doTestSend} disabled={testSending || !testPhone.trim() || !(message || context).trim()}
                                            className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-wa-teal text-white text-xs font-bold disabled:opacity-50">
                                            {testSending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} {testSending ? 'Sending…' : 'Send test'}
                                        </button>
                                    </div>
                                    {testResult && <p role="status" className={`text-xs ${testResult.ok ? 'text-emerald-600' : 'text-rose-600'}`}>{testResult.text}</p>}
                                </div>
                            </StepCard>

                            {/* 5. Rules */}
                            <StepCard n={5} title="Rules, follow-up & audience check" desc="Who is left out, automatic follow-ups, and how long it will take." done={steps[4].done}>
                                <CampaignAudienceOptions
                                    target={campaignMode === 'single' ? { contactId: selectedContactId || undefined } : { groupId: selectedGroupId || undefined }}
                                    delayMin={delays().delayMin}
                                    delayMax={delays().delayMax}
                                    policy={campaignPolicy}
                                    onPolicyChange={setCampaignPolicy}
                                    followupSequenceId={followupSequenceId}
                                    onFollowupChange={setFollowupSequenceId}
                                />
                            </StepCard>
                        </div>

                        {/* Right: preview, summary, launch */}
                        <aside className="xl:col-span-5 xl:sticky xl:top-24 space-y-5">
                            <div className="rounded-[2rem] bg-wa-dark p-3 shadow-2xl">
                                <div className="flex items-center gap-3 px-3 py-2.5">
                                    <div className="w-9 h-9 rounded-full bg-gradient-to-br from-violet-500 to-fuchsia-500 flex items-center justify-center text-white text-sm font-black">
                                        {(sample.name || '?').slice(0, 1).toUpperCase()}
                                    </div>
                                    <div className="min-w-0">
                                        <p className="text-sm font-bold text-white truncate">{sample.name || 'Customer'}</p>
                                        <p className="text-[11px] text-white/40 flex items-center gap-1"><Smartphone size={10} /> Preview{targetContact ? '' : ' (sample contact)'}</p>
                                    </div>
                                </div>
                                <div className="rounded-[1.5rem] bg-wa-bg p-4 min-h-[260px] max-h-[440px] overflow-y-auto custom-scrollbar flex flex-col justify-end"
                                    style={{ backgroundImage: 'radial-gradient(rgba(0,0,0,0.04) 1px, transparent 1px)', backgroundSize: '14px 14px' }}>
                                    <AnimatePresence mode="wait">
                                        {isGenerating ? (
                                            <motion.div key="typing" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                                                className="ml-auto flex items-center gap-1 px-4 py-3 rounded-2xl rounded-tr-sm bg-wa-message-sent shadow-sm">
                                                {[0, 1, 2].map((i) => <motion.span key={i} className="w-2 h-2 rounded-full bg-gray-400" animate={{ y: [0, -4, 0] }} transition={{ repeat: Infinity, duration: 0.8, delay: i * 0.15 }} />)}
                                            </motion.div>
                                        ) : previewText ? (
                                            <motion.div key="msg" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                                                className="ml-auto max-w-[88%] rounded-2xl rounded-tr-sm bg-wa-message-sent shadow-sm p-1.5">
                                                <p className="px-2 pt-1 text-[13px] leading-relaxed text-gray-800 whitespace-pre-wrap break-words">{previewText}</p>
                                                <p className="px-2 pb-0.5 text-right text-[10px] text-gray-500">{new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ✓✓</p>
                                            </motion.div>
                                        ) : (
                                            <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="m-auto text-center text-gray-500/70 text-sm space-y-2">
                                                <MessageSquare size={28} className="mx-auto opacity-40" />
                                                <p>Describe your goal and let the AI write it — the message shows here.</p>
                                            </motion.div>
                                        )}
                                    </AnimatePresence>
                                </div>
                            </div>

                            <div className="rounded-3xl bg-white border border-gray-100 shadow-sm p-5 space-y-4">
                                <label className="block space-y-1.5">
                                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Campaign name</span>
                                    <input type="text" maxLength={150} value={campaignName} onChange={(e) => setCampaignName(e.target.value)}
                                        placeholder={context.trim() ? `AI: ${context.trim().slice(0, 40)}…` : 'e.g. Hilsa offer – Dhaka'}
                                        className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-800 focus:outline-none focus:border-wa-teal" />
                                </label>
                                <dl className="divide-y divide-gray-100 text-sm">
                                    {[
                                        { k: 'Written by', v: drafts.length ? `AI · ${tone}, ${LANGUAGES.find((l) => l.id === language)?.label}` : message ? 'You' : '—' },
                                        { k: 'Audience', v: campaignMode === 'single' ? (targetContact?.name || '—') : (targetGroup ? `${targetGroup.name} · ${audienceCount.toLocaleString()} contacts` : '—') },
                                        { k: 'When', v: sendMode === 'now' ? 'Right away' : (scheduledLabel || 'Pick a date') },
                                        ...(sendMode === 'schedule' && recurrence ? [{ k: 'Repeats', v: describeRule(recurrence) }] : []),
                                        { k: 'Speed', v: speedText },
                                        { k: 'Follow-up', v: followupSequenceId ? 'On' : 'None' },
                                    ].map((r) => (
                                        <div key={r.k} className="flex items-start justify-between gap-4 py-2">
                                            <dt className="text-gray-500 shrink-0">{r.k}</dt>
                                            <dd className="font-semibold text-gray-800 text-right truncate">{r.v}</dd>
                                        </div>
                                    ))}
                                </dl>
                                <CampaignPlanPanel input={{
                                    count: audienceCount,
                                    groupId: campaignMode === 'group' ? selectedGroupId || undefined : undefined,
                                    sendMode: sendMode === 'schedule' ? 'later' : 'now',
                                    scheduledAt: sendMode === 'schedule' ? scheduledAt : undefined,
                                    ...delays(),
                                    executionWindows: campaignWindows.length ? campaignWindows : undefined,
                                    respectExecutionWindows,
                                    recurrence: sendMode === 'schedule' ? recurrence : null,
                                    policy: campaignPolicy || undefined,
                                }} />
                                                                <button onClick={abLaunch ? launchAB : (sendMode === 'now' ? sendNow : schedule)} disabled={!canLaunch && !done}
                                    className={`w-full py-4 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition-all disabled:cursor-not-allowed ${done ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-500/30' : canLaunch ? 'bg-wa-teal text-white hover:bg-emerald-600 shadow-lg shadow-wa-teal/30 hover:-translate-y-0.5' : 'bg-gray-200 text-gray-400'}`}>
                                    {done === 'sent' ? <><CheckCircle size={18} /> Campaign started — see Campaigns</>
                                        : done === 'scheduled' ? <><CheckCircle size={18} /> Campaign scheduled</>
                                            : busy ? <><Loader2 size={18} className="animate-spin" /> {isSending ? 'Starting…' : 'Scheduling…'}</>
                                                : abLaunch ? <><Rocket size={18} /> A/B split · {audienceCount ? `send to ${audienceCount.toLocaleString()} ${audienceCount === 1 ? 'person' : 'people'}` : 'two variants'}</>
                                                    : sendMode === 'now' ? <><Rocket size={18} /> {audienceCount ? `Send to ${audienceCount.toLocaleString()} ${audienceCount === 1 ? 'person' : 'people'}` : 'Send now'}</>
                                                        : <><Calendar size={18} /> Schedule campaign</>}
                                </button>
                                {!canLaunch && !done && !busy && (
                                    <p className="text-xs text-gray-400 text-center">
                                        {!message.trim() ? 'Write or generate the message first.' : !hasTarget ? 'Choose who gets it.' : sendMode === 'schedule' && !scheduledAt ? 'Choose when it starts.' : sendMode === 'now' && !isConnected ? 'WhatsApp is offline: connect first, or schedule it.' : ''}
                                    </p>
                                )}
                                {error && !isGenerating && <p role="alert" className="text-xs text-rose-600 text-center">{error}</p>}
                                <p className="flex items-start gap-1.5 text-[11px] text-gray-400"><ShieldCheck size={13} className="shrink-0 mt-px text-wa-teal" /> Sent by the campaign engine: STOP replies, the blocklist, the daily limit and Campaign Rules apply, and every message is tracked in the report.</p>
                            </div>
                        </aside>
                    </div>
                </div>
            )}

            <AnimatePresence>
                {showDatePicker && (
                    <PremiumDateTimePicker
                        mode="datetime"
                        value={scheduledAt}
                        onChange={setScheduledAt}
                        onClose={() => setShowDatePicker(false)}
                        label="Campaign start"
                    />
                )}
            </AnimatePresence>
            <AnimatePresence>
                {activeWindowPicker && (
                    <PremiumDateTimePicker
                        mode="time"
                        value={campaignWindows[activeWindowPicker.idx][activeWindowPicker.field]}
                        onChange={(t) => {
                            const updated = [...campaignWindows];
                            updated[activeWindowPicker.idx] = { ...updated[activeWindowPicker.idx], [activeWindowPicker.field]: t };
                            setCampaignWindows(updated);
                        }}
                        onClose={() => setActiveWindowPicker(null)}
                        label={`Sending hours ${activeWindowPicker.field === 'start' ? 'start' : 'end'}`}
                    />
                )}
            </AnimatePresence>
        </div>
    );
};

export default AIGenerator;
