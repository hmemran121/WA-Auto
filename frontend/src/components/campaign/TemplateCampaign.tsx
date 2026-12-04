import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FileText, ChevronDown, Users, User, Send, Clock, Loader2, CheckCircle, MessageSquare, X, Image as ImageIcon, Video, Plus, Paperclip, Calendar, Settings2, Search, RotateCcw, Smartphone, ShieldCheck, Gauge, Braces, Rocket } from 'lucide-react';
import { Contact, Group, TemplateOption } from './types';
import PremiumSelect from '../common/PremiumSelect';
import PremiumDateTimePicker from '../common/PremiumDateTimePicker';
import { Socket } from 'socket.io-client';
import { isCurrentlyInsideActiveWindow } from '../common/windowUtils';
import { apiFetch } from '../../services/apiClient';
import CampaignAudienceOptions, { CampaignPolicyOverride } from './CampaignAudienceOptions';
import { StepCard, Seg, Switch } from './CampaignFormUi';
import RecurrencePicker, { describeRule } from './RecurrencePicker';
import BestTimeHint from './BestTimeHint';
import CampaignPlanPanel from './CampaignPlanPanel';
import type { RecurrenceRule } from './types';

interface TemplateCampaignProps {
    showTemplateCampaign: boolean;
    setShowTemplateCampaign: (show: boolean) => void;
    /** Inside the Campaign page tabs: no own collapsible header (the page shows the section title). */
    embedded?: boolean;
    contacts: Contact[];
    groups: Group[];
    isConnected: boolean;
    socket: Socket | null;
}

const TemplateCampaign: React.FC<TemplateCampaignProps> = ({
    showTemplateCampaign, setShowTemplateCampaign, contacts, groups, isConnected, socket, embedded = false
}) => {
    const [allTemplates, setAllTemplates] = useState<TemplateOption[]>([]);
    const [templateSearch, setTemplateSearch] = useState('');
    const [selectedTemplate, setSelectedTemplate] = useState<TemplateOption | null>(null);
    const [tmplCampaignMode, setTmplCampaignMode] = useState<'single' | 'group'>('group');
    const [tmplContactId, setTmplContactId] = useState('');
    const [tmplGroupId, setTmplGroupId] = useState('');
    const [tmplSendMode, setTmplSendMode] = useState<'now' | 'schedule'>('now');
    const [tmplScheduledAt, setTmplScheduledAt] = useState('');
    const [tmplCampaignName, setTmplCampaignName] = useState('');
    const [campaignPolicy, setCampaignPolicy] = useState<CampaignPolicyOverride | null>(null);
    const [followupSequenceId, setFollowupSequenceId] = useState<number | null>(null);
    const [recurrence, setRecurrence] = useState<RecurrenceRule | null>(null);
    const [isTemplateSending, setIsTemplateSending] = useState(false);
    const [isTemplateScheduling, setIsTemplateScheduling] = useState(false);
    const [showPremiumPicker, setShowPremiumPicker] = useState(false);
    const [templateSendSuccess, setTemplateSendSuccess] = useState(false);
    const [templateScheduleSuccess, setTemplateScheduleSuccess] = useState(false);
    const [showDatePicker, setShowDatePicker] = useState(false);
    const [tmplProgress, setTmplProgress] = useState({ current: 0, total: 0 });
    const [customMinDelay, setCustomMinDelay] = useState<string>('');
    const [customMaxDelay, setCustomMaxDelay] = useState<string>('');
    const [advancedSpeedMode, setAdvancedSpeedMode] = useState(false);
    const [showJitterOverrides, setShowJitterOverrides] = useState(false);
    const [campaignWindows, setCampaignWindows] = useState<{ start: string, end: string }[]>([]);
    const [showWindowOverrides, setShowWindowOverrides] = useState(false);
    const [respectExecutionWindows, setRespectExecutionWindows] = useState(true);
    const [activeWindowPicker, setActiveWindowPicker] = useState<{ idx: number, field: 'start' | 'end' } | null>(null);
    const [adjustmentNotice, setAdjustmentNotice] = useState<string | null>(null);
    const [globalSettings, setGlobalSettings] = useState<any>({});
    const [pendingSafetyPopup, setPendingSafetyPopup] = useState<{ title: string, reason: string } | null>(null);
    const [tmplWaitSeconds, setTmplWaitSeconds] = useState(30);
    const [abEnabled, setAbEnabled] = useState(false);
    const [variantB, setVariantB] = useState('');
    const [bestHour, setBestHour] = useState<number | null>(null);
    const [smartTimeLoading, setSmartTimeLoading] = useState(false);
    const [testPhone, setTestPhone] = useState('');
    const [testSending, setTestSending] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
    const stopRef = useRef(false);
    const mediaInputRef = useRef<HTMLInputElement>(null);
    const editorRef = useRef<HTMLTextAreaElement>(null);
    const [editableContent, setEditableContent] = useState('');
    const [editableMediaUrl, setEditableMediaUrl] = useState('');
    const isWindowsActive = respectExecutionWindows && globalSettings.enable_windows !== 'false';
    const isInsideActiveWindow = isWindowsActive ? isCurrentlyInsideActiveWindow(
        campaignWindows,
        globalSettings.enable_windows,
        parseInt(globalSettings.timezone_offset || '0', 10)
    ) : false;

    const formatTime12h = (t: string) => {
        if (!t) return '--:--';
        const [h, m] = t.split(':');
        const hours = parseInt(h);
        const ampm = hours >= 12 ? 'PM' : 'AM';
        const h12 = hours % 12 || 12;
        return `${h12}:${m} ${ampm}`;
    };

    useEffect(() => {
        if (showTemplateCampaign) {
            if (allTemplates.length === 0) {
                apiFetch('/api/templates')
                    .then(r => r.json())
                    .then(setAllTemplates)
                    .catch(err => console.error('Failed to load templates:', err));
            }

            apiFetch('/api/settings')
                .then(r => r.json())
                .then(data => {
                    if (data.success) {
                        setGlobalSettings(data.settings || {});
                        if (data.settings?.execution_windows && campaignWindows.length === 0) {
                            setCampaignWindows(JSON.parse(data.settings.execution_windows));
                        }

                        // Smart Initialization for Speed States
                        if (data.settings?.scheduler_delay_min_ms && data.settings?.scheduler_delay_max_ms) {
                            const minVal = parseInt(data.settings.scheduler_delay_min_ms) / 1000;
                            const maxVal = parseInt(data.settings.scheduler_delay_max_ms) / 1000;
                            const avgVal = Math.round((minVal + maxVal) / 2);
                            setTmplWaitSeconds(avgVal);
                            if (!customMinDelay) setCustomMinDelay(minVal.toString());
                            if (!customMaxDelay) setCustomMaxDelay(maxVal.toString());
                        }
                    }
                })
                .catch(err => console.error('Failed to load global settings:', err));
        }
    }, [showTemplateCampaign, allTemplates.length]);

    const handleMediaUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        const formData = new FormData();
        formData.append('file', file);

        try {
            const res = await apiFetch('/api/upload', {
                method: 'POST',
                body: formData
            });
            const data = await res.json();
            if (data.url) {
                setEditableMediaUrl(`${data.url}`);
            }
        } catch (err) {
            console.error('Media upload failed:', err);
        }
    };

    // Shared by "send now", "schedule" and "A/B": the media block to send with this template message
    // (an empty editableMediaUrl means "no media" even when the template has one).
    const buildFinalAttachments = (): any[] | undefined => {
        if (!selectedTemplate) return undefined;
        const originalFirstMediaUrl = selectedTemplate.media_path
            ? (selectedTemplate.media_path.startsWith('http') ? selectedTemplate.media_path : `${selectedTemplate.media_path}`)
            : '';
        if (!editableMediaUrl) return [];
        if (editableMediaUrl !== originalFirstMediaUrl) return [{ url: editableMediaUrl }];
        return selectedTemplate.attachments || (selectedTemplate.media_path ? [{ url: selectedTemplate.media_path }] : []);
    };
    const buildDelays = () => {
        if (!showJitterOverrides) return { delayMin: undefined as number | undefined, delayMax: undefined as number | undefined };
        if (advancedSpeedMode) {
            return {
                delayMin: customMinDelay ? parseInt(customMinDelay) * 1000 : undefined,
                delayMax: customMaxDelay ? parseInt(customMaxDelay) * 1000 : undefined,
            };
        }
        return { delayMin: Math.max(5000, (tmplWaitSeconds - 5) * 1000), delayMax: (tmplWaitSeconds + 5) * 1000 };
    };

    // Smart send-time: the hour most people open messages, from the recipients history.
    const useSmartTime = async () => {
        setSmartTimeLoading(true);
        try {
            const res = await apiFetch('/api/campaigns/best-send-time');
            const data = await res.json();
            if (data.success && data.bestHour != null) {
                setBestHour(data.bestHour);
                if (tmplSendMode === 'schedule') {
                    const [y, m, d] = tmplScheduledAt && !/^\d{4}-\d{2}-\d{2}$/.test(tmplScheduledAt)
                        ? new Date(tmplScheduledAt).toISOString().slice(0, 10).split('-').map(Number)
                        : new Date().toISOString().slice(0, 10).split('-').map(Number);
                    setTmplScheduledAt(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(data.bestHour).padStart(2, '0')}:00`);
                }
            }
        } catch { /* non-fatal */ }
        finally { setSmartTimeLoading(false); }
    };

    // Test send: one real message to a number you give, no campaign tracking.
    const doTestSend = async () => {
        setTestSending(true); setTestResult(null);
        try {
            const res = await apiFetch('/api/campaigns/test-send', {
                method: 'POST',
                body: JSON.stringify({ phone: testPhone, text: (editableContent || selectedTemplate?.content || '').trim() || '(test message)' }),
            });
            const data = await res.json();
            if (data.success) setTestResult({ ok: true, text: `Test message sent to +${testPhone}` });
            else if (data.unconfirmed) setTestResult({ ok: true, text: `Sent to +${testPhone} (no delivery confirmation yet)` });
            else setTestResult({ ok: false, text: data.error || 'Test send failed' });
        } catch (e: any) { setTestResult({ ok: false, text: e.message || 'Test send failed' }); }
        finally { setTestSending(false); }
    };

    // A/B launch: same audience, two message versions, each person gets exactly one (stable split).
    const handleTemplateAB = async () => {
        if (!isConnected || !selectedTemplate || !variantB.trim()) return;

        let source: any[] = [];
        if (tmplCampaignMode === 'single') {
            source = contacts.filter(c => String(c.id) === String(tmplContactId));
        } else {
            try {
                const r = await apiFetch(`/api/groups/${tmplGroupId}/contacts`);
                const rows = await r.json();
                if (!Array.isArray(rows)) throw new Error(rows?.error || 'Could not load the group');
                source = rows.map((c: any) => ({ id: c.id, name: c.name, phone: c.number, city: c.city, companyName: c.company_name, address: c.address, email: c.email, lastPurchase: c.last_purchase }));
            } catch (err: any) {
                alert('Could not load the group members: ' + err.message);
                return;
            }
        }
        const targets = source.map((c: any) => ({ id: c.id, name: c.name, phone: c.phone, city: c.city, companyName: c.companyName, address: c.address, email: c.email, lastPurchase: c.lastPurchase }));
        if (targets.length === 0) {
            alert(`No recipients found for the selected ${tmplCampaignMode === 'single' ? 'contact' : 'group'}.`);
            return;
        }

        let templateContent = selectedTemplate.content;
        if (!templateContent) {
            try {
                const res = await apiFetch(`/api/templates/${selectedTemplate.id}`);
                const data = await res.json();
                if (data.success) templateContent = data.template.content;
                else throw new Error(data.error || 'Template not found');
            } catch (err: any) {
                alert("Failed to fetch template content: " + err.message);
                return;
            }
        }

        const { delayMin, delayMax } = buildDelays();
        const attachments = buildFinalAttachments();

        setIsTemplateSending(true);
        setTmplProgress({ current: 0, total: targets.length });
        try {
            const res = await apiFetch('/api/campaigns/ab', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: tmplCampaignName.trim() || `A/B: ${selectedTemplate.title}`,
                    targets,
                    variants: [editableContent || templateContent, variantB.trim()],
                    delayMin,
                    delayMax,
                    executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                    respectExecutionWindows,
                    attachments: attachments && attachments.length > 0 ? attachments : undefined,
                    policy: campaignPolicy || undefined,
                    followupSequenceId: followupSequenceId || undefined,
                }),
            });
            const resData = await res.json();
            if (!resData.success) throw new Error(resData.error || 'Failed to start the A/B campaign');

            setTemplateSendSuccess(true);
            setTimeout(() => {
                setTemplateSendSuccess(false);
                setShowTemplateCampaign(false);
            }, 2000);
            setTmplContactId('');
            setTmplGroupId('');
            setTmplCampaignName('');
        } catch (err: any) {
            console.error('Failed to start the A/B campaign:', err);
            alert("Error: " + (err.message || "Failed to start the A/B campaign. Check backend logs."));
        } finally {
            setIsTemplateSending(false);
        }
    };

    const handleTemplateSendNow = async () => {
        if (!isConnected || !selectedTemplate) {
            alert(!isConnected ? "WhatsApp not connected!" : "Please select a template.");
            return;
        }

        // Group members come from the server: rule-based groups compute their members there, and saved
        // groups get exact membership. Only the fields the message uses are sent (small request for thousands).
        let source: any[] = [];
        if (tmplCampaignMode === 'single') {
            source = contacts.filter(c => String(c.id) === String(tmplContactId));
        } else {
            try {
                const r = await apiFetch(`/api/groups/${tmplGroupId}/contacts`);
                const rows = await r.json();
                if (!Array.isArray(rows)) throw new Error(rows?.error || 'Could not load the group');
                source = rows.map((c: any) => ({ id: c.id, name: c.name, phone: c.number, city: c.city, companyName: c.company_name, address: c.address, email: c.email, lastPurchase: c.last_purchase }));
            } catch (err: any) {
                alert('Could not load the group members: ' + err.message);
                return;
            }
        }
        const targets = source
            .map((c: any) => ({ id: c.id, name: c.name, phone: c.phone, city: c.city, companyName: c.companyName, address: c.address, email: c.email, lastPurchase: c.lastPurchase }));

        if (targets.length === 0) {
            alert(`No recipients found for the selected ${tmplCampaignMode === 'single' ? 'contact' : 'group'}.`);
            return;
        }

        setIsTemplateSending(true);
        setTmplProgress({ current: 0, total: targets.length });
        stopRef.current = false;

        let templateContent = selectedTemplate.content;
        if (!templateContent) {
            try {
                const res = await apiFetch(`/api/templates/${selectedTemplate.id}`);
                const data = await res.json();
                if (data.success) {
                    templateContent = data.template.content;
                } else { throw new Error(data.error || "Template not found"); }
            } catch (err: any) {
                alert("Failed to fetch template content: " + err.message);
                setIsTemplateSending(false);
                return;
            }
        }

        try {
            const finalAttachments = buildFinalAttachments();
            const { delayMin, delayMax } = buildDelays();

            const bodyPayload = {
                name: tmplCampaignName.trim() || `Template: ${selectedTemplate.title}`,
                targets,
                text: editableContent || templateContent,
                templateId: selectedTemplate.id,
                delayMin,
                delayMax,
                executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                respectExecutionWindows,
                attachments: finalAttachments && finalAttachments.length > 0 ? finalAttachments : undefined,
                policy: campaignPolicy || undefined,
                followupSequenceId: followupSequenceId || undefined
            };

            const response = await apiFetch('/api/campaigns/run-instant', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bodyPayload)
            });
            const resData = await response.json();
            if (!resData.success) throw new Error(resData.error || 'Failed to start campaign');

            setTemplateSendSuccess(true);
            setTimeout(() => {
                setTemplateSendSuccess(false);
                setShowTemplateCampaign(false);
            }, 2000);
            setTmplContactId('');
            setTmplGroupId('');
            setTmplCampaignName('');
        } catch (err: any) {
            console.error('Failed to start server-side campaign:', err);
            alert("Error: " + (err.message || "Failed to start server-side execution. Check backend logs."));
        } finally {
            setIsTemplateSending(false);
        }
    };

    const handleTemplateSchedule = async () => {
        if (!selectedTemplate) {
            alert("Please select a template first.");
            return;
        }
        if (!tmplScheduledAt) {
            alert("Please select a scheduled date and time.");
            return;
        }

        const targetId = tmplCampaignMode === 'single' ? tmplContactId : tmplGroupId;
        const targetType = tmplCampaignMode === 'single' ? 'contact' : 'group';

        const targetObj = tmplCampaignMode === 'single'
            ? contacts.find(c => String(c.id) === String(tmplContactId))
            : groups.find(g => String(g.id) === String(tmplGroupId));

        if (!targetId || !targetObj) {
            alert(`Please select a valid ${targetType} for the campaign.`);
            return;
        }

        let scheduledDate: Date;
        if (isWindowsActive && !isInsideActiveWindow && /^\d{4}-\d{2}-\d{2}$/.test(tmplScheduledAt)) {
            const [y, m, d] = tmplScheduledAt.split('-').map(Number);
            scheduledDate = new Date(y, m - 1, d, 0, 0, 0);
        } else {
            scheduledDate = new Date(tmplScheduledAt);
        }

        const now = new Date();
        const isToday = scheduledDate.toDateString() === now.toDateString();

        // 🧠 Smart Adjustment: if today and time is midnight or past, default to "now"
        // so that the scheduler's next-window logic can take over correctly.
        if (isWindowsActive && !isInsideActiveWindow && scheduledDate <= now) {
            if (scheduledDate.toDateString() === now.toDateString()) {
                scheduledDate = new Date(now.getTime() + 1000);
            }
        } else if (!isWindowsActive && scheduledDate.toDateString() === now.toDateString() && scheduledDate <= now) {
            scheduledDate = new Date(now.getTime() + 120000); // +2 mins fallback for legacy
        } else if (isWindowsActive && isInsideActiveWindow && scheduledDate <= now) {
            scheduledDate = new Date(now.getTime() + 120000); // +2 mins buffer if manually picking a past time inside active window manually
        }

        if (scheduledDate.getTime() <= now.getTime()) {
            alert("Scheduled time must be in the future.");
            return;
        }

        let templateContent = selectedTemplate.content;
        if (!templateContent) {
            try {
                const res = await apiFetch(`/api/templates/${selectedTemplate.id}`);
                const data = await res.json();
                if (data.success) {
                    templateContent = data.template.content;
                } else { throw new Error(data.error || "Template not found"); }
            } catch (err: any) {
                alert("Failed to fetch template content: " + err.message);
                return;
            }
        }

        const name = tmplCampaignName.trim() || `Template: ${selectedTemplate.title}`;

        const finalAttachments = buildFinalAttachments();
        const { delayMin, delayMax } = buildDelays();

        setIsTemplateScheduling(true);
        try {
            const res = await apiFetch('/api/campaigns/schedule', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name,
                    message: editableContent || templateContent,
                    target_type: targetType,
                    target_id: targetId,
                    target_name: targetObj.name,
                    scheduled_at: scheduledDate.toISOString(),
                    total_recipients: targetType === 'group' ? (targetObj as any).contactCount || 0 : 1,
                    template_id: selectedTemplate.id,
                    delayMin,
                    delayMax,
                    // sending hours apply to scheduled campaigns too (they used to be sent with hours off)
                    executionWindows: campaignWindows.length > 0 ? campaignWindows : undefined,
                    respectExecutionWindows,
                    recurrence: recurrence || undefined,
                    attachments: finalAttachments && finalAttachments.length > 0 ? finalAttachments : undefined,
                    policy: campaignPolicy || undefined,
                    followupSequenceId: followupSequenceId || undefined
                }),
            });
            const data = await res.json();
            if (data.success) {
                setTemplateScheduleSuccess(true);
                setTmplCampaignName('');
                setTmplScheduledAt('');
                setTmplSendMode('now');
                setRecurrence(null);
                if (data.warning) alert(data.warning);
                setTimeout(() => {
                    setTemplateScheduleSuccess(false);
                    setShowTemplateCampaign(false);
                }, 2000);
            } else {
                alert(data.error || "Failed to schedule campaign on server side.");
            }
        } catch (err: any) {
            console.error('Schedule failed:', err);
            alert("A network error occurred while scheduling the campaign.");
        } finally {
            setIsTemplateScheduling(false);
        }
    };

    // ── View helpers (layout only; sending logic is above) ─────────────────────────────────────
    const pickTemplate = (t: any) => {
        setSelectedTemplate(t);
        setEditableContent(t.content || t.body || '');
        setEditableMediaUrl(t.media_path ? (t.media_path.startsWith('http') ? t.media_path : `${t.media_path}`) : '');
    };
    const insertVariable = (v: string) => {
        const el = editorRef.current;
        const token = `{{${v}}}`;
        if (!el) { setEditableContent((c) => c + token); return; }
        const start = el.selectionStart ?? editableContent.length;
        const end = el.selectionEnd ?? editableContent.length;
        const next = editableContent.slice(0, start) + token + editableContent.slice(end);
        setEditableContent(next);
        requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + token.length, start + token.length); });
    };
    const targetGroup = groups.find((g: any) => String(g.id) === String(tmplGroupId)) as any;
    const targetContact = contacts.find((c) => String(c.id) === String(tmplContactId));
    const audienceCount = tmplCampaignMode === 'single' ? (targetContact ? 1 : 0) : (targetGroup?.contactCount || 0);
    const sample: any = targetContact || contacts[0] || { name: 'Rahim Uddin', phone: '8801700000000', city: 'Dhaka' };
    const previewText = (editableContent || '')
        .replace(/{{\s*(name|first_name|phone|number|city|company|email|date|time|group)\s*}}/gi, (_m, k: string) => {
            const key = k.toLowerCase();
            const map: Record<string, string> = {
                name: sample.name || '', first_name: (sample.name || '').split(' ')[0], phone: sample.phone || '', number: sample.phone || '',
                city: sample.city || '', company: sample.companyName || '', email: sample.email || '',
                date: new Date().toLocaleDateString(), time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), group: targetGroup?.name || '',
            };
            return map[key] ?? '';
        })
        .replace(/{([^{}]+)}/g, (_m, opts: string) => opts.split('|')[0]);
    const mediaKind = !editableMediaUrl ? null : /\.(mp4|webm|ogg)$/i.test(editableMediaUrl) ? 'video' : /\.(jpg|jpeg|png|gif|webp)$/i.test(editableMediaUrl) ? 'image' : 'file';
    const globalMin = parseInt(globalSettings.scheduler_delay_min_ms || '15000') / 1000;
    const globalMax = parseInt(globalSettings.scheduler_delay_max_ms || '25000') / 1000;
    const speedText = globalSettings.enable_jitter === 'false' ? 'Speed control off in Settings'
        : !showJitterOverrides ? `${globalMin}–${globalMax}s between messages (Settings)`
            : advancedSpeedMode ? `${customMinDelay || '?'}–${customMaxDelay || '?'}s between messages`
                : `~${tmplWaitSeconds}s between messages`;
    const hasTarget = tmplCampaignMode === 'single' ? !!tmplContactId : !!tmplGroupId;
    const abLaunch = abEnabled && !!variantB.trim();
    const canLaunch = !!selectedTemplate && hasTarget && !isTemplateSending && !isTemplateScheduling
        && (abLaunch ? isConnected : (tmplSendMode !== 'schedule' || !!tmplScheduledAt) && (tmplSendMode !== 'now' || isConnected));
    const steps = [
        { n: 1, label: 'Message', done: !!selectedTemplate && !!editableContent.trim() },
        { n: 2, label: 'Audience', done: hasTarget },
        { n: 3, label: 'Timing', done: tmplSendMode === 'now' || !!tmplScheduledAt },
        { n: 4, label: 'Rules', done: hasTarget },
    ];
    const filteredTemplates = allTemplates.filter((t) => t.title.toLowerCase().includes(templateSearch.toLowerCase()) || String(t.content || '').toLowerCase().includes(templateSearch.toLowerCase()));
    const scheduledLabel = tmplScheduledAt
        ? (isWindowsActive && !isInsideActiveWindow && /^\d{4}-\d{2}-\d{2}$/.test(tmplScheduledAt)
            ? new Date(tmplScheduledAt).toLocaleDateString([], { dateStyle: 'long' })
            : new Date(tmplScheduledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))
        : '';
    const VARS = ['name', 'first_name', 'city', 'company', 'phone', 'date'];




    return (
        <div className="relative">
            {!embedded && (
                <button onClick={() => setShowTemplateCampaign(!showTemplateCampaign)}
                    className="w-full flex items-center justify-between p-6 mb-4 rounded-3xl bg-white border border-gray-100 shadow-sm">
                    <span className="flex items-center gap-3 font-black text-gray-900"><FileText size={20} className="text-wa-teal" /> Template campaign</span>
                    <ChevronDown size={20} className={`text-gray-400 transition-transform ${showTemplateCampaign ? 'rotate-180' : ''}`} />
                </button>
            )}

            {(embedded || showTemplateCampaign) && (
                <div className="space-y-5">
                    {/* Progress */}
                    <ol className="flex items-center gap-2 overflow-x-auto pb-1" aria-label="Campaign steps">
                        {steps.map((s, i) => (
                            <li key={s.n} className="flex items-center gap-2 shrink-0">
                                <span className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold border ${s.done ? 'bg-wa-teal/10 border-wa-teal/30 text-wa-teal' : 'bg-white border-gray-200 text-gray-500'}`}>
                                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] ${s.done ? 'bg-wa-teal text-white' : 'bg-gray-100'}`}>{s.done ? <CheckCircle size={11} /> : s.n}</span>
                                    {s.label}
                                </span>
                                {i < steps.length - 1 && <span className={`w-6 h-px ${s.done ? 'bg-wa-teal/40' : 'bg-gray-200'}`} />}
                            </li>
                        ))}
                    </ol>

                    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                        {/* ── Left: the steps ── */}
                        <div className="xl:col-span-7 space-y-5">
                            {/* 1. Message */}
                            <StepCard n={1} title="Message" desc="Pick a saved template, then adjust the text or media for this campaign only." done={steps[0].done}
                                right={<span className="text-[11px] font-bold text-gray-400 tabular-nums">{allTemplates.length} templates</span>}>
                                <label className="relative block">
                                    <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
                                    <input type="text" placeholder="Search templates by title or text" aria-label="Search templates"
                                        className="w-full pl-10 pr-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-wa-teal"
                                        value={templateSearch} onChange={(e) => setTemplateSearch(e.target.value)} />
                                </label>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto custom-scrollbar pr-1" role="listbox" aria-label="Templates">
                                    {filteredTemplates.length === 0 && <p className="col-span-full text-sm text-gray-400 py-6 text-center">No templates found. Create one in Templates.</p>}
                                    {filteredTemplates.map((t) => {
                                        const on = selectedTemplate?.id === t.id;
                                        return (
                                            <button key={t.id} role="option" aria-selected={on} onClick={() => pickTemplate(t)}
                                                className={`text-left p-3.5 rounded-2xl border transition-all ${on ? 'border-wa-teal bg-wa-teal/5 ring-2 ring-wa-teal/15' : 'border-gray-100 bg-gray-50/60 hover:bg-white hover:border-gray-200 hover:shadow-sm'}`}>
                                                <div className="flex items-start justify-between gap-2">
                                                    <p className={`font-bold text-sm leading-tight line-clamp-1 ${on ? 'text-wa-teal' : 'text-gray-800'}`}>{t.title}</p>
                                                    {on ? <CheckCircle size={15} className="text-wa-teal shrink-0" /> : t.media_path ? <ImageIcon size={14} className="text-gray-300 shrink-0" /> : null}
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 line-clamp-2">{t.content || '—'}</p>
                                            </button>
                                        );
                                    })}
                                </div>

                                {selectedTemplate && (
                                    <div className="space-y-3 pt-1">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Text for this campaign</span>
                                            <button onClick={() => pickTemplate(selectedTemplate)} className="flex items-center gap-1 text-xs font-bold text-gray-500 hover:text-wa-teal">
                                                <RotateCcw size={12} /> Restore template
                                            </button>
                                        </div>
                                        <div className="rounded-2xl border border-gray-200 focus-within:border-wa-teal focus-within:ring-2 focus-within:ring-wa-teal/10 transition-all">
                                            <textarea ref={editorRef} value={editableContent} onChange={(e) => setEditableContent(e.target.value)} rows={6}
                                                aria-label="Message text" placeholder="Write the message…"
                                                className="w-full px-4 py-3 bg-transparent rounded-t-2xl text-sm leading-relaxed text-gray-800 outline-none resize-y" />
                                            <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-t border-gray-100 bg-gray-50/60 rounded-b-2xl">
                                                <Braces size={13} className="text-gray-400" />
                                                {VARS.map((v) => (
                                                    <button key={v} type="button" onClick={() => insertVariable(v)}
                                                        className="px-2 py-0.5 rounded-md bg-white border border-gray-200 text-[11px] font-semibold text-gray-600 hover:border-wa-teal hover:text-wa-teal">
                                                        {v}
                                                    </button>
                                                ))}
                                                <span className="ml-auto text-[11px] text-gray-400 tabular-nums">{editableContent.length} chars</span>
                                            </div>
                                        </div>
                                        <p className="text-[11px] text-gray-400">Tip: <code className="text-gray-500">{'{Hi|Hello|Salam}'}</code> picks one at random for each person, so messages don't look identical.</p>

                                        <div className="flex flex-wrap items-center gap-3">
                                            <input type="file" ref={mediaInputRef} onChange={handleMediaUpload} className="hidden" accept="image/*,video/*,.pdf,.doc,.docx" />
                                            {editableMediaUrl ? (
                                                <div className="flex items-center gap-3 p-2 pr-3 rounded-2xl border border-gray-200 bg-white">
                                                    <div className="w-12 h-12 rounded-xl overflow-hidden bg-gray-100 flex items-center justify-center text-gray-400">
                                                        {mediaKind === 'image' ? <img src={editableMediaUrl} alt="" className="w-full h-full object-cover" /> : mediaKind === 'video' ? <Video size={20} /> : <Paperclip size={20} />}
                                                    </div>
                                                    <div className="min-w-0">
                                                        <p className="text-xs font-bold text-gray-700 truncate max-w-[12rem]">{editableMediaUrl.split('/').pop()}</p>
                                                        <p className="text-[11px] text-gray-400 capitalize">{mediaKind}</p>
                                                    </div>
                                                    <button onClick={() => mediaInputRef.current?.click()} className="text-xs font-bold text-wa-teal hover:underline">Change</button>
                                                    <button onClick={() => setEditableMediaUrl('')} aria-label="Remove media" className="p-1 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50"><X size={14} /></button>
                                                </div>
                                            ) : (
                                                <button onClick={() => mediaInputRef.current?.click()}
                                                    className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-dashed border-gray-300 text-xs font-bold text-gray-600 hover:border-wa-teal hover:text-wa-teal">
                                                    <Paperclip size={14} /> Add photo, video or file
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </StepCard>

                            {/* 2. Audience */}
                            <StepCard n={2} title="Audience" desc="One person, or a group (dynamic groups update themselves)." done={steps[1].done}>
                                <Seg label="Audience type" value={tmplCampaignMode} onChange={setTmplCampaignMode}
                                    options={[{ id: 'group', label: 'Group', icon: <Users size={15} /> }, { id: 'single', label: 'One contact', icon: <User size={15} /> }]} />
                                {tmplCampaignMode === 'single' ? (
                                    <PremiumSelect label="Contact" icon={User} variant="emerald" value={tmplContactId} onChange={setTmplContactId}
                                        options={contacts.map((c) => ({ value: c.id, label: c.name, description: c.phone }))} />
                                ) : (
                                    <PremiumSelect label="Group" icon={Users} variant="emerald" value={tmplGroupId} onChange={setTmplGroupId}
                                        options={groups.map((g: any) => ({ value: g.id, label: `${g.name}${g.rules ? ' · dynamic' : ''}`, description: `${g.contactCount || 0} contacts` }))} />
                                )}
                            </StepCard>

                            {/* 3. Timing */}
                            <StepCard n={3} title="Timing & speed" desc="Send now or later. Gaps between messages and sending hours protect the number." done={steps[2].done}>
                                <Seg label="When to send" value={tmplSendMode} onChange={setTmplSendMode}
                                    options={[{ id: 'now', label: 'Send now', icon: <Send size={15} /> }, { id: 'schedule', label: 'Schedule', icon: <Calendar size={15} /> }]} />

                                {tmplSendMode === 'schedule' && (
                                    <button onClick={() => setShowDatePicker(true)}
                                        className="w-full flex items-center justify-between px-4 py-3 rounded-2xl border border-gray-200 hover:border-wa-teal text-sm text-left">
                                        <span className={scheduledLabel ? 'font-bold text-gray-800' : 'text-gray-400'}>
                                            {scheduledLabel || 'Choose the start date and time'}
                                        </span>
                                        <Calendar size={17} className="text-gray-400" />
                                    </button>
                                )}
                                {tmplSendMode === 'schedule' && <BestTimeHint onPick={(v) => setTmplScheduledAt(v)} />}
                                {tmplSendMode === 'schedule' && <RecurrencePicker value={recurrence} onChange={setRecurrence} startAt={tmplScheduledAt} />}

                                {/* Sending hours */}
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
                                    {respectExecutionWindows && (
                                        <>
                                            <button type="button" onClick={() => {
                                                if (globalSettings.enable_windows === 'false') {
                                                    setPendingSafetyPopup({ title: 'Sending hours are off', reason: 'গ্লোবাল সেটিংস থেকে "Safety Windows" অফ করা আছে। সেফ উইন্ডো ছাড়া যে কোনো সময় মেসেজ পাঠালে আপনার একাউন্ট হাই-রিক্স জোনে থাকবে।' });
                                                } else setShowWindowOverrides(!showWindowOverrides);
                                            }} className="text-xs font-bold text-wa-teal hover:underline">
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

                                {/* Speed */}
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
                                                    <div className="flex justify-between text-xs text-gray-500"><span>Faster</span><span className="font-bold text-gray-800 tabular-nums">~{tmplWaitSeconds}s</span><span>Safer</span></div>
                                                    <input type="range" min="10" max="120" value={tmplWaitSeconds} onChange={(e) => setTmplWaitSeconds(Number(e.target.value))}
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
                                                    ? `Best so far: ${bestHour % 12 || 12}:00 — when most people open your messages.`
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
                                            <p className="text-xs text-gray-500">Send two versions to half the audience each; compare which works.</p>
                                        </div>
                                        <Switch on={abEnabled} onChange={() => { setAbEnabled((v) => !v); if (abEnabled) setVariantB(''); }} label="A / B" />
                                    </div>
                                    {abEnabled && (
                                        <div className="space-y-2">
                                            <label className="block space-y-1">
                                                <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Variant B (Variant A is the template text above)</span>
                                                <textarea value={variantB} onChange={(e) => setVariantB(e.target.value)} rows={3} aria-label="Variant B message"
                                                    placeholder="A second version to test against the one above."
                                                    className="w-full px-4 py-3 rounded-2xl border border-gray-200 text-sm leading-relaxed focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 resize-y" />
                                            </label>
                                            <p className="text-[11px] text-gray-400">Each person gets exactly one variant (stable split); the split overrides “Send now / Schedule” — both start right away.</p>
                                        </div>
                                    )}
                                </div>

                                {/* Test send */}
                                <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
                                    <p className="text-sm font-bold text-gray-800">Test to one number</p>
                                    <div className="flex flex-wrap gap-2">
                                        <input type="tel" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="8801XXXXXXXXX" maxLength={15}
                                            aria-label="Test number" className="flex-1 min-w-[12rem] px-3 py-2.5 rounded-xl border border-gray-200 text-sm tabular-nums focus:outline-none focus:border-wa-teal" />
                                        <button type="button" onClick={doTestSend} disabled={testSending || !testPhone.trim()}
                                            className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-wa-teal text-white text-xs font-bold disabled:opacity-50">
                                            {testSending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} {testSending ? 'Sending…' : 'Send test'}
                                        </button>
                                    </div>
                                    {testResult && <p role="status" className={`text-xs ${testResult.ok ? 'text-emerald-600' : 'text-rose-600'}`}>{testResult.text}</p>}
                                </div>
                            </StepCard>

                            {/* 4. Rules */}
                            <StepCard n={4} title="Rules, follow-up & audience check" desc="Who is left out, automatic follow-ups, and how long it will take." done={steps[3].done}>
                                <CampaignAudienceOptions
                                    target={tmplCampaignMode === 'single' ? { contactId: tmplContactId || undefined } : { groupId: tmplGroupId || undefined }}
                                    delayMin={showJitterOverrides ? (advancedSpeedMode ? (customMinDelay ? parseInt(customMinDelay) * 1000 : undefined) : Math.max(5000, (tmplWaitSeconds - 5) * 1000)) : undefined}
                                    delayMax={showJitterOverrides ? (advancedSpeedMode ? (customMaxDelay ? parseInt(customMaxDelay) * 1000 : undefined) : (tmplWaitSeconds + 5) * 1000) : undefined}
                                    policy={campaignPolicy}
                                    onPolicyChange={setCampaignPolicy}
                                    followupSequenceId={followupSequenceId}
                                    onFollowupChange={setFollowupSequenceId}
                                />
                            </StepCard>
                        </div>

                        {/* ── Right: preview, summary, launch (sticky) ── */}
                        <aside className="xl:col-span-5 xl:sticky xl:top-24 space-y-5">
                            {/* Phone preview */}
                            <div className="rounded-[2rem] bg-wa-dark p-3 shadow-2xl">
                                <div className="flex items-center gap-3 px-3 py-2.5">
                                    <div className="w-9 h-9 rounded-full bg-gradient-to-br from-wa-teal to-emerald-400 flex items-center justify-center text-white text-sm font-black">
                                        {(sample.name || '?').slice(0, 1).toUpperCase()}
                                    </div>
                                    <div className="min-w-0">
                                        <p className="text-sm font-bold text-white truncate">{sample.name || 'Customer'}</p>
                                        <p className="text-[11px] text-white/40 flex items-center gap-1"><Smartphone size={10} /> Preview{targetContact ? '' : ' (sample contact)'}</p>
                                    </div>
                                </div>
                                <div className="rounded-[1.5rem] bg-wa-bg p-4 min-h-[260px] max-h-[440px] overflow-y-auto custom-scrollbar flex flex-col justify-end"
                                    style={{ backgroundImage: 'radial-gradient(rgba(0,0,0,0.04) 1px, transparent 1px)', backgroundSize: '14px 14px' }}>
                                    {selectedTemplate && (editableContent || editableMediaUrl) ? (
                                        <div className="ml-auto max-w-[88%] rounded-2xl rounded-tr-sm bg-wa-message-sent shadow-sm p-1.5">
                                            {mediaKind === 'image' && <img src={editableMediaUrl} alt="" className="rounded-xl w-full max-h-52 object-cover mb-1" />}
                                            {mediaKind === 'video' && <video src={editableMediaUrl} className="rounded-xl w-full max-h-52 mb-1" />}
                                            {mediaKind === 'file' && (
                                                <div className="flex items-center gap-2 p-2 mb-1 rounded-xl bg-black/5 text-xs text-gray-700"><Paperclip size={14} /> <span className="truncate">{editableMediaUrl.split('/').pop()}</span></div>
                                            )}
                                            {previewText && <p className="px-2 pt-1 text-[13px] leading-relaxed text-gray-800 whitespace-pre-wrap break-words">{previewText}</p>}
                                            <p className="px-2 pb-0.5 text-right text-[10px] text-gray-500">{new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ✓✓</p>
                                        </div>
                                    ) : (
                                        <div className="m-auto text-center text-gray-500/70 text-sm space-y-2">
                                            <MessageSquare size={28} className="mx-auto opacity-40" />
                                            <p>Pick a template to see how the message will look.</p>
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Summary + launch */}
                            <div className="rounded-3xl bg-white border border-gray-100 shadow-sm p-5 space-y-4">
                                <label className="block space-y-1.5">
                                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">Campaign name</span>
                                    <input id="tmpl-campaign-name" type="text" maxLength={150}
                                        placeholder={selectedTemplate ? `Template: ${selectedTemplate.title}` : 'e.g. Winter offer – Dhaka'}
                                        className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-800 focus:outline-none focus:border-wa-teal"
                                        value={tmplCampaignName} onChange={(e) => setTmplCampaignName(e.target.value)} />
                                </label>
                                <dl className="divide-y divide-gray-100 text-sm">
                                    {[
                                        { k: 'Template', v: selectedTemplate?.title || '—' },
                                        { k: 'Audience', v: tmplCampaignMode === 'single' ? (targetContact ? `${targetContact.name}` : '—') : (targetGroup ? `${targetGroup.name} · ${audienceCount.toLocaleString()} contacts` : '—') },
                                        { k: 'When', v: tmplSendMode === 'now' ? 'Right away' : (scheduledLabel || 'Pick a date') },
                                        ...(tmplSendMode === 'schedule' && recurrence ? [{ k: 'Repeats', v: describeRule(recurrence) }] : []),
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
                                    groupId: tmplCampaignMode === 'group' ? tmplGroupId || undefined : undefined,
                                    sendMode: tmplSendMode === 'schedule' ? 'later' : 'now',
                                    scheduledAt: tmplSendMode === 'schedule' ? tmplScheduledAt : undefined,
                                    delayMin: showJitterOverrides ? (advancedSpeedMode ? (customMinDelay ? parseInt(customMinDelay) * 1000 : undefined) : Math.max(5000, (tmplWaitSeconds - 5) * 1000)) : undefined,
                                    delayMax: showJitterOverrides ? (advancedSpeedMode ? (customMaxDelay ? parseInt(customMaxDelay) * 1000 : undefined) : (tmplWaitSeconds + 5) * 1000) : undefined,
                                    executionWindows: campaignWindows.length ? campaignWindows : undefined,
                                    respectExecutionWindows,
                                    recurrence: tmplSendMode === 'schedule' ? recurrence : null,
                                    policy: campaignPolicy || undefined,
                                }} />

                                <AnimatePresence mode="wait">
                                    {isTemplateSending ? (
                                        <motion.div key="sending" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-2">
                                            <div className="w-full py-4 rounded-2xl flex items-center justify-center gap-3 bg-gray-900 text-white text-sm font-bold">
                                                <Loader2 size={18} className="animate-spin text-emerald-400" /> Starting the campaign…
                                            </div>
                                            <button onClick={() => { stopRef.current = true; }} className="w-full py-2.5 rounded-xl text-xs font-bold text-rose-600 hover:bg-rose-50">Stop</button>
                                        </motion.div>
                                    ) : (
                                        <motion.button key={tmplSendMode + String(templateSendSuccess || templateScheduleSuccess)}
                                            initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                                            whileHover={canLaunch ? { y: -2 } : undefined} whileTap={canLaunch ? { scale: 0.98 } : undefined}
                                            onClick={abLaunch ? handleTemplateAB : (tmplSendMode === 'now' ? handleTemplateSendNow : handleTemplateSchedule)}
                                            disabled={!canLaunch}
                                            className={`w-full py-4 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition-colors disabled:cursor-not-allowed ${(templateSendSuccess || templateScheduleSuccess) ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-500/30' : canLaunch ? 'bg-wa-teal text-white hover:bg-emerald-600 shadow-lg shadow-wa-teal/30' : 'bg-gray-200 text-gray-400'}`}>
                                            {templateSendSuccess ? <><CheckCircle size={18} /> Campaign started</>
                                                : templateScheduleSuccess ? <><CheckCircle size={18} /> Campaign scheduled</>
                                                    : isTemplateScheduling ? <><Loader2 size={18} className="animate-spin" /> Scheduling…</>
                                                        : abLaunch ? <><Rocket size={18} /> A/B split · {audienceCount ? `send to ${audienceCount.toLocaleString()} ${audienceCount === 1 ? 'person' : 'people'}` : 'two variants'}</>
                                                            : tmplSendMode === 'now' ? <><Rocket size={18} /> {audienceCount ? `Send to ${audienceCount.toLocaleString()} ${audienceCount === 1 ? 'person' : 'people'}` : 'Send now'}</>
                                                                : <><Calendar size={18} /> Schedule campaign</>}
                                        </motion.button>
                                    )}
                                </AnimatePresence>
                                {!canLaunch && !isTemplateSending && (
                                    <p className="text-xs text-gray-400 text-center">
                                        {!selectedTemplate ? 'Pick a template to continue.'
                                            : !hasTarget ? 'Choose who gets it.'
                                                : abLaunch ? (tmplSendMode === 'now' && !isConnected ? 'WhatsApp is offline: connect first, or turn off the split to schedule it.' : 'Write variant B to start the split.')
                                                    : tmplSendMode === 'schedule' && !tmplScheduledAt ? 'Choose when it starts.'
                                                        : tmplSendMode === 'now' && !isConnected ? 'WhatsApp is offline: connect first, or schedule it.'
                                                            : ''}
                                    </p>
                                )}
                                <p className="flex items-start gap-1.5 text-[11px] text-gray-400"><ShieldCheck size={13} className="shrink-0 mt-px text-wa-teal" /> STOP replies, the blocklist, the daily limit and Campaign Rules apply to every message.</p>
                            </div>
                        </aside>
                    </div>
                </div>
            )}

            {/* Pickers */}
            <AnimatePresence>
                {showDatePicker && (
                    <PremiumDateTimePicker
                        mode="datetime"
                        value={tmplScheduledAt}
                        onChange={setTmplScheduledAt}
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
                        onChange={(newTime) => {
                            const updated = [...campaignWindows];
                            updated[activeWindowPicker.idx] = { ...updated[activeWindowPicker.idx], [activeWindowPicker.field]: newTime };
                            setCampaignWindows(updated);
                        }}
                        onClose={() => setActiveWindowPicker(null)}
                        label={`Sending hours ${activeWindowPicker.field === 'start' ? 'start' : 'end'}`}
                    />
                )}
            </AnimatePresence>

            <AnimatePresence>
                {pendingSafetyPopup && (
                    <div className="fixed inset-0 z-[200000] flex items-center justify-center p-4">
                        <motion.div
                            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                            className="absolute inset-0 bg-rose-950/40 backdrop-blur-md"
                            onClick={() => setPendingSafetyPopup(null)}
                        />
                        <motion.div
                            initial={{ scale: 0.9, opacity: 0, y: 20 }}
                            animate={{ scale: 1, opacity: 1, y: 0 }}
                            exit={{ scale: 0.9, opacity: 0, y: 20 }}
                            className="relative w-full max-w-sm bg-white rounded-[2.5rem] p-8 shadow-2xl border border-rose-100 overflow-hidden"
                        >
                            <div className="absolute top-0 right-0 p-4 text-rose-500 opacity-10"><Clock size={120} /></div>
                            <div className="relative space-y-6">
                                <div className="p-4 bg-rose-500 w-fit rounded-2xl text-white shadow-lg shadow-rose-200">
                                    <Clock size={28} />
                                </div>
                                <div className="space-y-2">
                                    <h3 className="text-xl font-black text-gray-800 uppercase tracking-tight">{pendingSafetyPopup.title}</h3>
                                    <p className="text-[11px] font-bold text-gray-400 leading-relaxed uppercase tracking-widest">Global Status: <span className="text-rose-500">Disabled</span></p>
                                </div>
                                <div className="p-4 bg-rose-50 rounded-2xl border border-rose-100">
                                    <p className="text-xs font-bold text-rose-800 leading-relaxed">{pendingSafetyPopup.reason}</p>
                                </div>
                                <button
                                    onClick={() => setPendingSafetyPopup(null)}
                                    className="w-full py-4 bg-gray-900 text-white rounded-2xl font-black text-[10px] uppercase tracking-[0.2em] shadow-xl hover:bg-black transition-all"
                                >Understood</button>
                            </div>
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>
        </div>
    );
};

export default TemplateCampaign;
