import React, { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Socket } from 'socket.io-client';
import { motion } from 'framer-motion';

// Shared Components
import AIGenerator from './campaign/AIGenerator';
import TemplateCampaign from './campaign/TemplateCampaign';
import SmartBulkDelete from './campaign/SmartBulkDelete';
import ScheduledQueue from './campaign/ScheduledQueue';
import UnifiedCampaignTracker from './campaign/UnifiedCampaignTracker';
import FollowupSequences from './campaign/FollowupSequences';

// Types
import { Contact, Group, MessageLog } from './campaign/types';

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
}



// ─── Main Component ───────────────────────────────────────────────────────────

const CampaignView: React.FC<CampaignViewProps> = ({
  contacts, groups, isConnected, socket, scheduledCampaigns,
  onPause, onResume, onCancel, campaignExecution
}) => {
  const [showAiPanel, setShowAiPanel] = useState(true);
  const [showTemplateCampaign, setShowTemplateCampaign] = useState(false);
  const [showDeletePanel, setShowDeletePanel] = useState(false);
  const [showScheduleQueue, setShowScheduleQueue] = useState(false);

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      className="space-y-10 max-w-7xl mx-auto pb-24"
    >
      {/* Offline: sending is blocked, but reports, the queue and running campaigns stay visible
          (a 5,000-number campaign runs for days; a short disconnect must not hide its report) */}
      {!isConnected ? (
        <div role="status" className="flex items-start gap-4 p-5 rounded-2xl border border-amber-200 bg-amber-50">
          <div className="w-10 h-10 shrink-0 bg-amber-500 rounded-full flex items-center justify-center text-white"><AlertTriangle size={20} /></div>
          <div>
            <h3 className="font-black text-gray-800">WhatsApp Not Connected</h3>
            <p className="text-sm text-gray-600">
              New campaigns can't be sent until you scan the QR code from the 'Connect' menu. Reports and the queue below still work;
              a running campaign pauses by itself — resume it here after reconnecting.
            </p>
          </div>
        </div>
      ) : (
      <>
      <AIGenerator
        showAiPanel={showAiPanel}
        setShowAiPanel={setShowAiPanel}
        contacts={contacts}
        groups={groups}
        isConnected={isConnected}
        socket={socket}
      />

      <TemplateCampaign
        showTemplateCampaign={showTemplateCampaign}
        setShowTemplateCampaign={setShowTemplateCampaign}
        contacts={contacts}
        groups={groups}
        isConnected={isConnected}
        socket={socket}
      />

      <SmartBulkDelete
        showDeletePanel={showDeletePanel}
        setShowDeletePanel={setShowDeletePanel}
      />
      </>
      )}

      <UnifiedCampaignTracker
        socket={socket}
        onPause={onPause}
        onResume={onResume}
        onCancel={onCancel}
        campaignExecution={campaignExecution}
      />

      {/* Follow-up sequences: usable offline too (they only send when WhatsApp is ready) */}
      <FollowupSequences />

      {/* Legacy/Specific Queue maintained if needed, or Unified acts as super-set */}
      <ScheduledQueue
        showScheduleQueue={showScheduleQueue}
        setShowScheduleQueue={setShowScheduleQueue}
        socket={socket}
        scheduledCampaigns={scheduledCampaigns}
        onPause={onPause}
        onResume={onResume}
        onCancel={onCancel}
        campaignExecution={campaignExecution}
      />
    </motion.div>
  );
};

export default CampaignView;
