import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Rocket, BarChart3, CalendarClock, Repeat, Wrench, FileText, Sparkles, Check, List, CalendarDays } from 'lucide-react';
import { Socket } from 'socket.io-client';
import { motion, AnimatePresence } from 'framer-motion';

import AIGenerator from './campaign/AIGenerator';
import TemplateCampaign from './campaign/TemplateCampaign';
import SmartBulkDelete from './campaign/SmartBulkDelete';
import ScheduledQueue from './campaign/ScheduledQueue';
import UnifiedCampaignTracker, { CampaignRow } from './campaign/UnifiedCampaignTracker';
import FollowupSequences from './campaign/FollowupSequences';
import CampaignHeader, { Overview } from './campaign/CampaignHeader';
import SendingQueue, { useSendingQueue } from './campaign/SendingQueue';
import CampaignCalendar from './campaign/CampaignCalendar';
import { apiFetch } from '../services/apiClient';

import { Contact, Group } from './campaign/types';

interface CampaignViewProps {
  contacts: Contact[];
  groups: Group[];
  isConnected: boolean;
  socket: Socket | null;
  scheduledCampaigns: any[];
  onPause: (id: number) => Promise<void>;
  onResume: (id: number) => Promise<void>;
  onCancel: (id: number) => Promise<void>;
  campaignExecution?: any;
  /** Opens Settings (Campaign Rules live there). */
  onOpenSettings?: () => void;
}

type TabId = 'launch' | 'campaigns' | 'scheduled' | 'followups' | 'tools';
type LaunchMode = 'template' | 'ai';
const TAB_KEY = 'campaigns.tab';
const SCHEDULED_VIEW_KEY = 'campaigns.scheduledView';

const SectionTitle: React.FC<{ title: string; desc: string; right?: React.ReactNode }> = ({ title, desc, right }) => (
  <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
    <div>
      <h2 className="text-2xl font-black text-gray-900 tracking-tight">{title}</h2>
      <p className="text-sm text-gray-500 mt-0.5">{desc}</p>
    </div>
    {right}
  </div>
);

/**
 * Campaign page: a live header (quota, what is sending, 30-day reach and engagement, active rules) and
 * five tabs — New campaign, Campaigns (reports), Scheduled, Follow-ups, Tools. While WhatsApp is offline only
 * launching is blocked; reports, the queue and follow-up setup keep working.
 */
const CampaignView: React.FC<CampaignViewProps> = ({
  contacts, groups, isConnected, socket, scheduledCampaigns,
  onPause, onResume, onCancel, campaignExecution, onOpenSettings,
}) => {
  const [tab, setTab] = useState<TabId>(() => (localStorage.getItem(TAB_KEY) as TabId) || 'launch');
  const [mode, setMode] = useState<LaunchMode>('template');
  const [campaigns, setCampaigns] = useState<CampaignRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [overview, setOverview] = useState<Overview>({ policy: null, quota: null, warmupToday: null });
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queue = useSendingQueue(socket);
  const [scheduledView, setScheduledView] = useState<'calendar' | 'list'>(() => (localStorage.getItem(SCHEDULED_VIEW_KEY) as 'calendar' | 'list') || 'calendar');
  useEffect(() => { localStorage.setItem(SCHEDULED_VIEW_KEY, scheduledView); }, [scheduledView]);

  useEffect(() => { localStorage.setItem(TAB_KEY, tab); }, [tab]);

  const load = useCallback(async () => {
    try {
      const [c, p] = await Promise.all([
        apiFetch('/api/campaigns').then((r) => r.json()).catch(() => null),
        apiFetch('/api/campaign-policy').then((r) => r.json()).catch(() => null),
      ]);
      if (c?.success) setCampaigns(c.campaigns || []);
      if (p?.success) setOverview({ policy: p.policy, quota: p.quota, warmupToday: p.warmupToday });
    } finally { setLoading(false); }
  }, []);

  // Many events arrive while a campaign sends: refresh at most every 2 s
  const refreshSoon = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => { refreshTimer.current = null; load(); }, 2000);
  }, [load]);

  useEffect(() => {
    load();
    if (!socket) return;
    const events = ['scheduled_campaigns_changed', 'process_end', 'campaign_policy_changed', 'campaign_recipient_update'];
    events.forEach((e) => socket.on(e, refreshSoon));
    return () => {
      events.forEach((e) => socket.off(e, refreshSoon));
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [socket, load, refreshSoon]);

  const live = campaigns.filter((c) => c.status === 'running' || c.status === 'paused').length;
  const pending = campaigns.filter((c) => c.status === 'pending').length;
  const tabs: { id: TabId; label: string; icon: React.ReactNode; badge?: number; pulse?: boolean }[] = [
    { id: 'launch', label: 'New campaign', icon: <Rocket size={16} /> },
    { id: 'campaigns', label: 'Campaigns', icon: <BarChart3 size={16} />, badge: live || undefined, pulse: live > 0 },
    { id: 'scheduled', label: 'Scheduled', icon: <CalendarClock size={16} />, badge: pending || undefined },
    { id: 'followups', label: 'Follow-ups', icon: <Repeat size={16} /> },
    { id: 'tools', label: 'Tools', icon: <Wrench size={16} /> },
  ];

  const modes: { id: LaunchMode; title: string; desc: string; icon: React.ReactNode; tone: string }[] = [
    { id: 'template', title: 'Template campaign', desc: 'Send a saved template to a contact or group — now or on a schedule, with rules, follow-ups and an audience check.', icon: <FileText size={22} />, tone: 'from-wa-teal to-emerald-500' },
    { id: 'ai', title: 'AI-written campaign', desc: 'Describe the goal; AI writes a personal message for each person.', icon: <Sparkles size={22} />, tone: 'from-violet-500 to-fuchsia-500' },
  ];

  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} className="space-y-8 max-w-7xl mx-auto pb-24">
      <CampaignHeader
        isConnected={isConnected}
        campaigns={campaigns}
        overview={overview}
        onNewCampaign={() => setTab('launch')}
        onOpenSettings={onOpenSettings}
      />

      {/* Tabs */}
      <nav className="sticky top-0 z-30 -mx-1 px-1 py-2 bg-wa-light/80 backdrop-blur-xl" aria-label="Campaign sections">
        <div className="flex gap-1 p-1.5 rounded-2xl bg-white border border-gray-100 shadow-sm overflow-x-auto" role="tablist">
          {tabs.map((t) => {
            const active = tab === t.id;
            return (
              <button key={t.id} role="tab" aria-selected={active} onClick={() => setTab(t.id)}
                className={`relative flex-1 min-w-max flex items-center justify-center gap-2 px-4 py-3 rounded-xl text-sm font-bold transition-colors ${active ? 'text-white' : 'text-gray-500 hover:text-gray-800 hover:bg-gray-50'}`}>
                {active && <motion.span layoutId="campaign-tab" className="absolute inset-0 rounded-xl bg-gray-900 shadow-lg" transition={{ type: 'spring', stiffness: 400, damping: 34 }} />}
                <span className="relative flex items-center gap-2">
                  {t.icon}{t.label}
                  {t.badge !== undefined && (
                    <span className={`min-w-[1.25rem] h-5 px-1.5 rounded-full text-[10px] font-black flex items-center justify-center ${active ? 'bg-wa-teal text-white' : 'bg-gray-100 text-gray-600'}`}>
                      {t.pulse && <span className="w-1.5 h-1.5 mr-1 rounded-full bg-emerald-400 animate-pulse" />}{t.badge}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      <AnimatePresence mode="wait">
        <motion.section key={tab} role="tabpanel" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2 }} className="space-y-6">
          {tab === 'launch' && (
            <>
              <SectionTitle title="Launch a campaign" desc="Pick how the message is written. Campaign rules and the daily limit always apply." />
              {!isConnected && (
                <div role="status" className="flex items-start gap-3 p-4 rounded-2xl border border-amber-200 bg-amber-50">
                  <AlertTriangle size={18} className="text-amber-600 shrink-0 mt-0.5" />
                  <p className="text-sm text-amber-900">
                    <b>WhatsApp is offline.</b> You can prepare and schedule a campaign now; “Send now” works after you scan the QR code in Connect.
                    A running campaign pauses by itself — resume it from <button onClick={() => setTab('campaigns')} className="font-bold underline">Campaigns</button> after reconnecting.
                  </p>
                </div>
              )}
                <>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4" role="radiogroup" aria-label="How the message is written">
                    {modes.map((m) => {
                      const on = mode === m.id;
                      return (
                        <button key={m.id} role="radio" aria-checked={on} onClick={() => setMode(m.id)}
                          className={`relative text-left p-5 rounded-3xl border-2 bg-white transition-all ${on ? 'border-wa-teal shadow-xl shadow-wa-teal/10' : 'border-transparent shadow-sm hover:shadow-md hover:border-gray-200'}`}>
                          <div className="flex items-start gap-4">
                            <div className={`w-12 h-12 shrink-0 rounded-2xl bg-gradient-to-br ${m.tone} text-white flex items-center justify-center shadow-lg`}>{m.icon}</div>
                            <div className="pr-8">
                              <p className="font-black text-gray-900">{m.title}</p>
                              <p className="text-sm text-gray-500 mt-0.5">{m.desc}</p>
                            </div>
                          </div>
                          <span className={`absolute top-5 right-5 w-6 h-6 rounded-full flex items-center justify-center border-2 transition-all ${on ? 'bg-wa-teal border-wa-teal text-white' : 'border-gray-200 text-transparent'}`}><Check size={14} /></span>
                        </button>
                      );
                    })}
                  </div>
                  {mode === 'template' ? (
                    <TemplateCampaign embedded showTemplateCampaign setShowTemplateCampaign={() => { /* always open here */ }}
                      contacts={contacts} groups={groups} isConnected={isConnected} socket={socket} />
                  ) : (
                    <AIGenerator embedded showAiPanel setShowAiPanel={() => { /* always open here */ }}
                      contacts={contacts} groups={groups} isConnected={isConnected} socket={socket} />
                  )}
                </>
            </>
          )}

          {tab === 'campaigns' && (
            <>
              <SectionTitle title="Campaigns" desc="Every campaign with its funnel. Open a report to see each person, save a segment as a group, or resend to failed numbers." />
              <SendingQueue socket={socket} snapshot={queue} />
              <UnifiedCampaignTracker queue={queue} socket={socket} campaigns={campaigns} loading={loading} onRefresh={load}
                onPause={onPause} onResume={onResume} onCancel={onCancel} />
            </>
          )}

          {tab === 'scheduled' && (
            <>
              <SectionTitle title="Scheduled" desc="What is planned, day by day — including the coming runs of repeating campaigns — and the scheduled queue."
                right={
                  <div className="flex p-1 rounded-xl bg-white border border-gray-100 shadow-sm" role="radiogroup" aria-label="View">
                    {([['calendar', 'Calendar', <CalendarDays size={14} key="c" />], ['list', 'List', <List size={14} key="l" />]] as const).map(([id, label, icon]) => (
                      <button key={id} role="radio" aria-checked={scheduledView === id} onClick={() => setScheduledView(id)}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold ${scheduledView === id ? 'bg-gray-900 text-white' : 'text-gray-500 hover:text-gray-800'}`}>{icon}{label}</button>
                    ))}
                  </div>
                } />
              {scheduledView === 'calendar' ? (
                <CampaignCalendar socket={socket} />
              ) : (
                <ScheduledQueue embedded showScheduleQueue setShowScheduleQueue={() => { /* always open here */ }}
                  socket={socket} scheduledCampaigns={scheduledCampaigns}
                  onPause={onPause} onResume={onResume} onCancel={onCancel} campaignExecution={campaignExecution} />
              )}
            </>
          )}

          {tab === 'followups' && (
            <>
              <SectionTitle title="Follow-up sequences" desc="Automatic reminders after a campaign — only to people who have not replied, ordered or said STOP. Choose one on the campaign form." />
              <FollowupSequences embedded />
            </>
          )}

          {tab === 'tools' && (
            <>
              <SectionTitle title="Tools" desc="Clean up campaign messages you sent by mistake." />
              <SmartBulkDelete embedded showDeletePanel setShowDeletePanel={() => { /* always open here */ }} />
            </>
          )}
        </motion.section>
      </AnimatePresence>
    </motion.div>
  );
};

export default CampaignView;
