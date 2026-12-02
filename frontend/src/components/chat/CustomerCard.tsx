import React from 'react';
import { Wallet, ShoppingBag, Clock, Send } from 'lucide-react';

/**
 * Business view of the customer inside the chat side panel (message-section Phase 4):
 * due from the ledger, open orders, order history and one-click due reminder text.
 */

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
    ai_draft: { label: 'AI ড্রাফট', cls: 'bg-violet-50 text-violet-700' },
    pending: { label: 'পেন্ডিং', cls: 'bg-amber-50 text-amber-700' },
    processing: { label: 'প্রসেসিং', cls: 'bg-sky-50 text-sky-700' },
    shipped: { label: 'পাঠানো হয়েছে', cls: 'bg-indigo-50 text-indigo-700' },
    delivered: { label: 'ডেলিভার্ড', cls: 'bg-emerald-50 text-emerald-700' },
    cancelled: { label: 'বাতিল', cls: 'bg-gray-100 text-gray-500' },
    returned: { label: 'ফেরত', cls: 'bg-rose-50 text-rose-700' },
    merged: { label: 'মার্জড', cls: 'bg-gray-100 text-gray-500' },
};
const OPEN = ['ai_draft', 'pending', 'processing', 'shipped'];
const money = (v: any) => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : 0;
};
const tk = (n: number) => `৳${Math.round(n).toLocaleString('en-IN')}`;

interface Props {
    contact: any;
    orders: any[];
    onWriteReminder: (text: string) => void;
}

export const CustomerCard: React.FC<Props> = ({ contact, orders, onWriteReminder }) => {
    const list = Array.isArray(orders) ? orders : [];
    const due = money(contact?.previous_due);
    const open = list.filter(o => OPEN.includes(o.status));
    const done = list.filter(o => o.status === 'delivered');
    const lifetime = list.filter(o => !['cancelled', 'merged', 'ai_draft'].includes(o.status)).reduce((s, o) => s + money(o.total_amount), 0);
    const last = list.find(o => !['cancelled', 'merged'].includes(o.status));
    const name = contact?.name && contact.name !== 'Unknown' ? contact.name : '';

    const reminder = () => onWriteReminder(
        `আসসালামু আলাইকুম${name ? ` ${name}` : ''}, আপনার বর্তমান বকেয়া ${tk(due)}। সুবিধামতো সময়ে পরিশোধ করার অনুরোধ রইল। কোনো প্রশ্ন থাকলে জানাবেন। ধন্যবাদ!`
    );

    return (
        <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2">
                <div className={`p-3 rounded-2xl border ${due > 0 ? 'bg-rose-50 border-rose-100' : 'bg-emerald-50 border-emerald-100'}`}>
                    <div className="flex items-center gap-1 text-[10px] font-black uppercase tracking-widest text-gray-500"><Wallet size={11} /> বকেয়া</div>
                    <div className={`text-base font-black mt-1 ${due > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{tk(due)}</div>
                </div>
                <div className="p-3 rounded-2xl border bg-white border-gray-100">
                    <div className="flex items-center gap-1 text-[10px] font-black uppercase tracking-widest text-gray-500"><ShoppingBag size={11} /> অর্ডার</div>
                    <div className="text-base font-black mt-1 text-gray-800">{done.length}<span className="text-[10px] text-gray-400 font-bold"> ডেলিভার্ড</span></div>
                </div>
                <div className="p-3 rounded-2xl border bg-white border-gray-100">
                    <div className="flex items-center gap-1 text-[10px] font-black uppercase tracking-widest text-gray-500"><Clock size={11} /> শেষ</div>
                    <div className="text-[11px] font-black mt-1.5 text-gray-800">{last?.created_at ? new Date(last.created_at).toLocaleDateString([], { day: '2-digit', month: 'short' }) : '—'}</div>
                </div>
            </div>
            <div className="text-[11px] text-gray-500">মোট কেনাকাটা: <span className="font-black text-gray-800">{tk(lifetime)}</span>{list.length ? ` · ${list.length}টা অর্ডার` : ''}</div>

            {due > 0 && (
                <button onClick={reminder} className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black shadow-sm">
                    <Send size={13} /> বকেয়ার রিমাইন্ডার লিখুন
                </button>
            )}

            {open.length > 0 && (
                <div>
                    <div className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">খোলা অর্ডার</div>
                    <div className="space-y-1.5">
                        {open.slice(0, 5).map(o => {
                            const st = STATUS_LABEL[o.status] || { label: o.status, cls: 'bg-gray-100 text-gray-600' };
                            const balance = Math.max(0, money(o.total_amount) - money(o.amount_paid));
                            return (
                                <div key={o.id} className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-gray-100">
                                    <div className="min-w-0">
                                        <div className="text-xs font-black text-gray-800">#{o.id} <span className={`ml-1 text-[9px] px-1.5 py-0.5 rounded ${st.cls}`}>{st.label}</span></div>
                                        <div className="text-[10px] text-gray-400">{o.created_at ? new Date(o.created_at).toLocaleDateString() : ''}</div>
                                    </div>
                                    <div className="text-right">
                                        <div className="text-xs font-black text-gray-800">{tk(money(o.total_amount))}</div>
                                        {balance > 0 && <div className="text-[10px] font-bold text-rose-500">বাকি {tk(balance)}</div>}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {list.length > open.length && (
                <details className="rounded-xl bg-white border border-gray-100 p-2.5">
                    <summary className="text-[11px] font-bold text-gray-600 cursor-pointer">আগের অর্ডার ({list.length - open.length})</summary>
                    <div className="mt-2 space-y-1">
                        {list.filter(o => !OPEN.includes(o.status)).slice(0, 10).map(o => {
                            const st = STATUS_LABEL[o.status] || { label: o.status, cls: 'bg-gray-100 text-gray-600' };
                            return (
                                <div key={o.id} className="flex justify-between text-[11px]">
                                    <span className="text-gray-600">#{o.id} · {o.created_at ? new Date(o.created_at).toLocaleDateString() : ''} <span className={`ml-1 text-[9px] px-1 rounded ${st.cls}`}>{st.label}</span></span>
                                    <span className="font-bold text-gray-800">{tk(money(o.total_amount))}</span>
                                </div>
                            );
                        })}
                    </div>
                </details>
            )}
        </div>
    );
};
