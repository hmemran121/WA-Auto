import React, { useState, useEffect } from 'react';
import { 
  ShieldAlert, 
  Server, 
  Cpu, 
  HardDrive, 
  Users, 
  Building2, 
  Megaphone, 
  CheckCircle2, 
  XCircle, 
  Loader2, 
  RefreshCw,
  Trash2,
  Send,
  Sliders,
  Activity
} from 'lucide-react';
import { apiFetch } from '../services/apiClient';

interface Tenant {
  id: string;
  business_name: string;
  slug: string;
  industry: string;
  plan_tier: string;
  status: 'active' | 'suspended' | 'expired';
  monthly_msg_limit: number;
  current_month_usage: number;
  customer_count: string;
  campaign_count: string;
  order_count: string;
  staff_count: string;
  created_at: string;
}

interface Telemetry {
  uptimeSeconds: number;
  nodeVersion: string;
  platform: string;
  cpuCount: number;
  memory: {
    total: number;
    used: number;
    free: number;
    percentage: number;
  };
  connectedWhatsAppSessions: number;
  totalTenants: number;
  totalUsers: number;
}

interface Announcement {
  id: string;
  title: string;
  message: string;
  type: string;
  created_at: string;
  created_by_name?: string;
}

export const SuperAdminView: React.FC = () => {
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);

  // New announcement form
  const [noticeTitle, setNoticeTitle] = useState('');
  const [noticeMessage, setNoticeMessage] = useState('');
  const [noticeType, setNoticeType] = useState('info');
  const [isPublishingNotice, setIsPublishingNotice] = useState(false);

  const fetchAllData = async () => {
    setIsLoading(true);
    try {
      const [tenantsRes, teleRes, annRes] = await Promise.all([
        apiFetch('/api/v1/admin/tenants').then(r => r.json()),
        apiFetch('/api/v1/admin/telemetry').then(r => r.json()),
        apiFetch('/api/v1/admin/announcements').then(r => r.json())
      ]);

      if (tenantsRes.success) setTenants(tenantsRes.data.tenants);
      if (teleRes.success) setTelemetry(teleRes.data.telemetry);
      if (annRes.success) setAnnouncements(annRes.data.announcements);
    } catch (err) {
      console.error('Failed to load SuperAdmin telemetry:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchAllData();
  }, []);

  const handleToggleStatus = async (tenant: Tenant) => {
    const newStatus = tenant.status === 'active' ? 'suspended' : 'active';
    if (!window.confirm(`Are you sure you want to ${newStatus === 'suspended' ? 'SUSPEND' : 'ACTIVATE'} ${tenant.business_name}?`)) {
      return;
    }

    setActionLoadingId(tenant.id);
    try {
      const res = await apiFetch(`/api/v1/admin/tenants/${tenant.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: newStatus })
      });
      const data = await res.json();
      if (data.success) {
        setTenants(prev => prev.map(t => t.id === tenant.id ? { ...t, status: newStatus } : t));
      } else {
        alert(data.error || 'Failed to update tenant status');
      }
    } catch (err: any) {
      alert('Error updating tenant: ' + err.message);
    } finally {
      setActionLoadingId(null);
    }
  };

  const handlePublishNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noticeTitle.trim() || !noticeMessage.trim()) return;

    setIsPublishingNotice(true);
    try {
      const res = await apiFetch('/api/v1/admin/announcements', {
        method: 'POST',
        body: JSON.stringify({
          title: noticeTitle.trim(),
          message: noticeMessage.trim(),
          type: noticeType
        })
      });
      const data = await res.json();
      if (data.success) {
        setAnnouncements([data.data.announcement, ...announcements]);
        setNoticeTitle('');
        setNoticeMessage('');
        alert('🎉 System announcement broadcasted to all active dashboards!');
      } else {
        alert(data.error || 'Failed to broadcast announcement');
      }
    } catch (err: any) {
      alert('Error broadcasting announcement: ' + err.message);
    } finally {
      setIsPublishingNotice(false);
    }
  };

  const handleDeleteNotice = async (id: string) => {
    if (!window.confirm('Delete this announcement?')) return;
    try {
      await apiFetch(`/api/v1/admin/announcements/${id}`, { method: 'DELETE' });
      setAnnouncements(prev => prev.filter(a => a.id !== id));
    } catch (err: any) {
      alert('Failed to delete announcement: ' + err.message);
    }
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto pb-12 font-sans">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-6 rounded-2xl shadow-xl text-white">
        <div>
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-purple-500/20 text-purple-400 border border-purple-500/30">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Platform SuperAdmin Control Plane</h1>
              <p className="text-xs sm:text-sm text-slate-400">Manage all business workspaces, server health, and platform broadcast alerts</p>
            </div>
          </div>
        </div>

        <button
          onClick={fetchAllData}
          disabled={isLoading}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-medium transition-all cursor-pointer self-start sm:self-center"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-purple-400' : ''}`} />
          <span>Refresh Telemetry</span>
        </button>
      </div>

      {/* Telemetry Cards */}
      {telemetry && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl">
            <div className="flex items-center justify-between text-slate-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>RAM Memory Usage</span>
              <HardDrive className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="text-2xl font-bold text-white mb-2">
              {telemetry.memory.percentage}%
              <span className="text-xs font-normal text-slate-400 ml-2">({telemetry.memory.used} MB / {telemetry.memory.total} MB)</span>
            </div>
            <div className="w-full bg-slate-800 h-2 rounded-full overflow-hidden">
              <div 
                className={`h-full transition-all ${telemetry.memory.percentage > 85 ? 'bg-rose-500' : 'bg-emerald-500'}`} 
                style={{ width: `${telemetry.memory.percentage}%` }}
              />
            </div>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl">
            <div className="flex items-center justify-between text-slate-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>CPU & Runtime</span>
              <Cpu className="w-4 h-4 text-indigo-400" />
            </div>
            <div className="text-2xl font-bold text-white">
              {telemetry.cpuCount} Cores
            </div>
            <p className="text-xs text-slate-400 mt-1">Uptime: {Math.round(telemetry.uptimeSeconds / 60)} mins • {telemetry.nodeVersion}</p>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl">
            <div className="flex items-center justify-between text-slate-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>Workspaces (Tenants)</span>
              <Building2 className="w-4 h-4 text-purple-400" />
            </div>
            <div className="text-2xl font-bold text-white">
              {telemetry.totalTenants} Active
            </div>
            <p className="text-xs text-slate-400 mt-1">{telemetry.totalUsers} Registered Staff & Admins</p>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl">
            <div className="flex items-center justify-between text-slate-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>WhatsApp Engines</span>
              <Activity className="w-4 h-4 text-teal-400" />
            </div>
            <div className="text-2xl font-bold text-white">
              {telemetry.connectedWhatsAppSessions} Connected
            </div>
            <p className="text-xs text-emerald-400 mt-1 flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
              Native PostgreSQL Active
            </p>
          </div>
        </div>
      )}

      {/* Tenants Table & Kill-Switch */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="p-6 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-white">Business Workspaces (Tenants)</h2>
            <p className="text-xs text-slate-400">View quotas, customer volumes, and enforce kill-switch suspension</p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 bg-slate-950/40 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                <th className="py-4 px-6">Business Name</th>
                <th className="py-4 px-6">Plan Tier</th>
                <th className="py-4 px-6">Status</th>
                <th className="py-4 px-6">Monthly Limit</th>
                <th className="py-4 px-6">Volumes</th>
                <th className="py-4 px-6 text-right">Kill Switch Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 text-sm">
              {tenants.map(tenant => (
                <tr key={tenant.id} className="hover:bg-slate-800/30 transition-colors">
                  <td className="py-4 px-6 font-medium text-white">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-400 flex items-center justify-center font-bold text-xs border border-emerald-500/20">
                        {tenant.business_name.charAt(0)}
                      </div>
                      <div>
                        <div>{tenant.business_name}</div>
                        <div className="text-[11px] text-slate-500 font-mono">{tenant.id}</div>
                      </div>
                    </div>
                  </td>

                  <td className="py-4 px-6">
                    <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold bg-purple-500/10 text-purple-400 border border-purple-500/20 uppercase tracking-wide">
                      {tenant.plan_tier}
                    </span>
                  </td>

                  <td className="py-4 px-6">
                    {tenant.status === 'active' ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Active
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-rose-500/10 text-rose-400 border border-rose-500/20">
                        <XCircle className="w-3.5 h-3.5" />
                        Suspended
                      </span>
                    )}
                  </td>

                  <td className="py-4 px-6 text-slate-300">
                    <div>{tenant.monthly_msg_limit.toLocaleString()} msgs/mo</div>
                    <div className="text-xs text-slate-500">Usage: {tenant.current_month_usage || 0} msgs</div>
                  </td>

                  <td className="py-4 px-6 text-xs text-slate-400">
                    <div>Customers: {tenant.customer_count}</div>
                    <div>Campaigns: {tenant.campaign_count} • Orders: {tenant.order_count}</div>
                  </td>

                  <td className="py-4 px-6 text-right">
                    <button
                      onClick={() => handleToggleStatus(tenant)}
                      disabled={actionLoadingId === tenant.id}
                      className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                        tenant.status === 'active'
                          ? 'bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 border border-rose-500/20'
                          : 'bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/20'
                      }`}
                    >
                      {actionLoadingId === tenant.id ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : tenant.status === 'active' ? (
                        'Suspend Workspace'
                      ) : (
                        'Activate Workspace'
                      )}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Global Announcements Section */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Create Announcement */}
        <div className="bg-slate-900 border border-slate-800 p-6 rounded-2xl shadow-xl h-fit">
          <div className="flex items-center gap-2.5 text-white font-bold text-lg mb-4">
            <Megaphone className="w-5 h-5 text-indigo-400" />
            <h2>Publish Global Notice</h2>
          </div>
          <p className="text-xs text-slate-400 mb-5">
            Pushes instant notifications and alert banners to all logged-in business operators via real-time WebSocket.
          </p>

          <form onSubmit={handlePublishNotice} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">Notice Title</label>
              <input
                type="text"
                value={noticeTitle}
                onChange={e => setNoticeTitle(e.target.value)}
                placeholder="e.g. Scheduled Server Maintenance at Midnight"
                required
                className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-800 rounded-xl text-white text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">Notice Type</label>
              <select
                value={noticeType}
                onChange={e => setNoticeType(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-800 rounded-xl text-white text-sm focus:outline-none focus:border-indigo-500"
              >
                <option value="info">Information (Blue)</option>
                <option value="warning">Warning (Yellow)</option>
                <option value="maintenance">Maintenance (Purple)</option>
                <option value="billing_alert">Billing Alert (Red)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">Detailed Message</label>
              <textarea
                value={noticeMessage}
                onChange={e => setNoticeMessage(e.target.value)}
                placeholder="Write your platform announcement here..."
                rows={4}
                required
                className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-800 rounded-xl text-white text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <button
              type="submit"
              disabled={isPublishingNotice}
              className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-400 hover:to-purple-500 text-white font-semibold rounded-xl text-sm transition-all flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-indigo-500/20"
            >
              {isPublishingNotice ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              <span>Broadcast Notice</span>
            </button>
          </form>
        </div>

        {/* Live Announcements List */}
        <div className="lg:col-span-2 bg-slate-900 border border-slate-800 p-6 rounded-2xl shadow-xl">
          <h2 className="text-lg font-bold text-white mb-4">Active Platform Notices</h2>
          {announcements.length === 0 ? (
            <div className="p-8 text-center text-slate-500 text-sm border border-dashed border-slate-800 rounded-xl">
              No active announcements broadcasted yet.
            </div>
          ) : (
            <div className="space-y-3">
              {announcements.map(ann => (
                <div key={ann.id} className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <span className={`px-2 py-0.5 text-[10px] font-bold rounded uppercase ${
                        ann.type === 'warning' ? 'bg-amber-500/20 text-amber-400' :
                        ann.type === 'maintenance' ? 'bg-purple-500/20 text-purple-400' :
                        ann.type === 'billing_alert' ? 'bg-rose-500/20 text-rose-400' :
                        'bg-blue-500/20 text-blue-400'
                      }`}>
                        {ann.type}
                      </span>
                      <h3 className="font-semibold text-white text-sm">{ann.title}</h3>
                    </div>
                    <p className="text-xs text-slate-400 leading-relaxed">{ann.message}</p>
                    <div className="text-[10px] text-slate-500 mt-2">
                      Broadcasted at {new Date(ann.created_at).toLocaleString()} {ann.created_by_name ? `by ${ann.created_by_name}` : ''}
                    </div>
                  </div>

                  <button
                    onClick={() => handleDeleteNotice(ann.id)}
                    className="p-1.5 text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer"
                    title="Delete notice"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default SuperAdminView;

