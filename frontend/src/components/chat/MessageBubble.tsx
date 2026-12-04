import React from 'react';
import { motion } from 'framer-motion';
import {
    Check, CheckCheck, CornerUpLeft, Trash2, User, MapPin, Play, Paperclip, Clock, AlertCircle, AlertTriangle, RotateCw,
} from 'lucide-react';
import { MessageLog } from '../../types';
import { VoiceMessage } from './VoiceMessage';
import { VoiceTranscript } from './WorkspaceParts';

/** What a bubble can ask the chat to do. Passed as one stable object so bubbles only re-render when their message changes. */
export interface BubbleActions {
    react: (msg: MessageLog, emoji: string) => void;
    reply: (msg: MessageLog) => void;
    remove: (msg: MessageLog) => void;
    retry: (msg: MessageLog) => void;
    downloadMedia: (id: string) => void;
    openMedia: (url: string, kind: 'image' | 'video') => void;
    notify: (type: 'success' | 'error', message: string) => void;
}

interface Props {
    msg: MessageLog;
    actions: BubbleActions;
    /** animate in (a message that just arrived); history renders without animation */
    animate: boolean;
    /** 'loading' or an error text while its missing media is being re-downloaded */
    downloadState?: string;
    /** voice-note transcript pushed live by another screen */
    liveTranscript?: string;
}

const MessageBubbleImpl: React.FC<Props> = ({ msg, actions, animate, downloadState, liveTranscript }) => {
    const isSystem = msg.type === 'sent';
    return (
                <motion.div
                    data-message-id={msg.whatsappId || msg.id}
                    // If bulk messages (initial load), skip animation entirely to save CPU and stop jitter
                    initial={animate ? { opacity: 0, y: 10, scale: 0.95 } : false}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={
                        !animate
                            ? { duration: 0 } // loaded history: no animation
                            : {
                                duration: 0.2,
                                ease: "easeOut",
                                y: { type: "spring", stiffness: 300, damping: 30 }
                            }
                    }
                    className={`flex ${isSystem ? 'justify-end' : 'justify-start'} group/msg relative`}
                >
                    <div className={`max-w-[85%] p-4 rounded-2xl shadow-sm relative group ${isSystem
                        ? 'bg-wa-message-sent text-wa-sidebar rounded-tr-none'
                        : 'bg-surface-2 text-wa-sidebar rounded-tl-none'
                        }`}>
                        {/* Hover Actions (Reply/React) - Positioned ABOVE for stability and no clipping */}
                        <div className={`absolute -top-10 ${isSystem ? 'right-0' : 'left-0'} opacity-0 group-hover:opacity-100 transition-all duration-300 translate-y-2 group-hover:translate-y-0 z-20 pointer-events-none group-hover:pointer-events-auto pb-4`}>
                            <div className="flex bg-surface-2/95 backdrop-blur-xl shadow-xl rounded-full px-3 py-1.5 border border-white/50 items-center gap-2 ring-1 ring-black/5">
                                {!isSystem && (
                                    <>
                                        <div className="flex items-center gap-1">
                                            {['❤️', '👍', '😂', '😮', '😢', '🙏'].map(emoji => (
                                                <button
                                                    key={emoji}
                                                    onClick={() => {
                                                        const newReaction = msg.reaction === emoji ? '' : emoji;
                                                        actions.react(msg, newReaction);
                                                    }}
                                                    className={`w-8 h-8 flex items-center justify-center hover:scale-125 rounded-full transition-all text-sm active:scale-95 ${msg.reaction === emoji ? 'bg-wa-teal/20 scale-110 shadow-sm border border-wa-teal/30' : 'hover:bg-surface-3/60'}`}
                                                >
                                                    {emoji}
                                                </button>
                                            ))}
                                        </div>
                                        <div className="w-[1px] h-4 bg-surface-3/40 mx-1"></div>
                                    </>
                                )}

                                <button
                                    onClick={() => actions.reply(msg)}
                                    className="w-8 h-8 flex items-center justify-center hover:scale-110 hover:bg-surface-3/60 rounded-full transition-all text-wa-teal active:scale-95"
                                    title="Reply"
                                >
                                    <CornerUpLeft size={18} />
                                </button>

                                {isSystem && (
                                    <>
                                        <div className="w-[1px] h-4 bg-surface-3/40 mx-1"></div>
                                        <button
                                            onClick={() => actions.remove(msg)}
                                            className="w-8 h-8 flex items-center justify-center hover:scale-110 hover:bg-red-500/10 rounded-full transition-all text-red-500 active:scale-95"
                                            title="Delete for Everyone"
                                        >
                                            <Trash2 size={16} />
                                        </button>
                                        <div className="w-[1px] h-4 bg-surface-3/40 mx-1"></div>
                                        <div className="flex items-center gap-1">
                                            {['❤️', '👍', '😂', '😮', '😢', '🙏'].map(emoji => (
                                                <button
                                                    key={emoji}
                                                    onClick={() => {
                                                        const newReaction = msg.reaction === emoji ? '' : emoji;
                                                        actions.react(msg, newReaction);
                                                    }}
                                                    className={`w-8 h-8 flex items-center justify-center hover:scale-125 rounded-full transition-all text-sm active:scale-95 ${msg.reaction === emoji ? 'bg-wa-teal/20 scale-110 shadow-sm border border-wa-teal/30' : 'hover:bg-surface-3/60'}`}
                                                >
                                                    {emoji}
                                                </button>
                                            ))}
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>

                        {msg.type !== 'sent' && msg.chatKind && msg.chatKind !== 'direct' && (msg.senderName || msg.senderNumber) && (
                            <div className="mb-1 text-[11px] font-bold text-wa-teal truncate">
                                {msg.senderName || msg.senderNumber}
                            </div>
                        )}
                        {!msg.mediaPath && msg.mediaType && /^\d+$/.test(String(msg.id)) && (
                            <div className="mb-2 flex items-center gap-2 flex-wrap">
                                <button
                                    onClick={() => actions.downloadMedia(String(msg.id))}
                                    disabled={downloadState === 'loading'}
                                    className="px-3 py-1.5 rounded-lg bg-black/5 hover:bg-black/10 text-xs font-bold disabled:opacity-60"
                                >
                                    {downloadState === 'loading' ? 'ডাউনলোড হচ্ছে…' : '⬇️ মিডিয়া ডাউনলোড করুন'}
                                </button>
                                {downloadState && downloadState !== 'loading' && (
                                    <span className="text-[10px] text-rose-600">{downloadState}</span>
                                )}
                            </div>
                        )}
                        {msg.quotedMsg && (
                            <div className="mb-2 p-3 bg-black/5 rounded-xl border-l-4 border-wa-teal text-xs italic opacity-80 line-clamp-2">
                                {msg.quotedMsg}
                            </div>
                        )}
                        {msg.mediaPath && (
                            <div className="mb-2 rounded-lg overflow-hidden border border-line bg-surface-3">
                                {msg.mediaType?.startsWith('image/') ? (
                                    <>
                                    <button
                                        type="button"
                                        onClick={() => actions.openMedia(`${msg.mediaPath}`, 'image')}
                                        className="block w-[260px] max-w-full h-[200px] bg-surface-3/60 cursor-zoom-in"
                                        title="বড় করে দেখুন"
                                    >
                                        <img
                                            src={`${msg.mediaPath}`}
                                            alt="Photo"
                                            loading="lazy"
                                            className="w-full h-full object-cover hover:opacity-95 transition-opacity"
                                        />
                                    </button>
                                    {(() => {
                                        // Photo description made for the AI auto-reply (metadata.image_description, or live)
                                        let described: string | undefined = liveTranscript;
                                        if (!described) {
                                            try {
                                                const m: any = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata;
                                                described = m && m.image_description ? String(m.image_description) : undefined;
                                            } catch { described = undefined; }
                                        }
                                        return described ? (
                                            <p className="px-2 py-1.5 text-[11px] leading-snug text-ink/80 bg-surface-2/70 max-w-[260px]" title="AI ছবির বর্ণনা">
                                                🤖 {described}
                                            </p>
                                        ) : null;
                                    })()}
                                    </>
                                ) : msg.mediaType?.startsWith('video/') ? (
                                    <div className="relative w-[260px] max-w-full h-[200px] bg-black">
                                        <video src={`${msg.mediaPath}`} preload="metadata" muted className="w-full h-full object-cover" />
                                        <button
                                            type="button"
                                            onClick={() => actions.openMedia(`${msg.mediaPath}`, 'video')}
                                            className="absolute inset-0 flex items-center justify-center bg-black/20 hover:bg-black/30 transition-colors"
                                            title="ভিডিও চালান"
                                        >
                                            <span className="w-12 h-12 rounded-full bg-surface-2/90 flex items-center justify-center shadow-lg"><Play size={22} className="text-ink ml-0.5" /></span>
                                        </button>
                                    </div>
                                ) : msg.mediaType === 'vcard' ? (() => {
                                    const meta = msg.metadata ? (typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata) : {};
                                    return (
                                        <div className="flex flex-col gap-2 p-4 bg-surface-2 border border-line rounded-xl shadow-sm min-w-[220px]">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-wa-teal/10 flex items-center justify-center text-wa-teal shrink-0">
                                                    <User size={20} />
                                                </div>
                                                <div className="flex-1 min-w-0">
                                                    <p className="text-sm font-bold truncate text-ink">{meta.name || 'Contact'}</p>
                                                    <p className="text-xs text-mut truncate">{meta.phone || 'No phone'}</p>
                                                </div>
                                            </div>
                                            <button
                                                className="w-full py-2 bg-surface-3 hover:bg-wa-teal/5 rounded-lg text-xs font-bold text-wa-teal transition-all border border-line active:scale-95"
                                                onClick={() => {
                                                    const vcfData = `BEGIN:VCARD\nVERSION:3.0\nFN:${meta.name}\nTEL;type=CELL;waid=${meta.phone}:+${meta.phone}\nEND:VCARD`;
                                                    const blob = new Blob([vcfData], { type: 'text/vcard' });
                                                    const url = window.URL.createObjectURL(blob);
                                                    const link = document.createElement('a');
                                                    link.href = url;
                                                    link.setAttribute('download', `${meta.name || 'contact'}.vcf`);
                                                    document.body.appendChild(link);
                                                    link.click();
                                                    document.body.removeChild(link);
                                                }}
                                            >
                                                Download Contact
                                            </button>
                                        </div>
                                    );
                                })() : msg.mediaType === 'location' ? (() => {
                                    const meta = msg.metadata ? (typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata) : {};
                                    return (
                                        <div
                                            className="flex flex-col gap-2 p-3 bg-surface-2 border border-line rounded-xl shadow-sm cursor-pointer hover:bg-surface-3 transition-colors max-w-[220px]"
                                            onClick={() => window.open(`https://www.google.com/maps?q=${meta.lat},${meta.lng}`, '_blank')}
                                        >
                                            <div className="flex items-center gap-2 text-wa-teal mb-1">
                                                <MapPin size={16} />
                                                <span className="text-xs font-bold">Location Shared</span>
                                            </div>
                                            <div className="text-[10px] text-mut bg-surface-3/60 p-2 rounded-lg break-all">
                                                {meta.name || `Lat: ${meta.lat}, Lng: ${meta.lng}`}
                                            </div>
                                            <span className="text-[10px] text-blue-500 underline font-medium">View on Google Maps</span>
                                        </div>
                                    );
                                })() : msg.mediaType?.startsWith('audio/') ? (
                                    <div>
                                        <VoiceMessage
                                            url={`${msg.mediaPath}`}
                                            isSystem={isSystem}
                                        />
                                        <div className="px-2 pb-1">
                                            <VoiceTranscript
                                                messageId={String(msg.id)}
                                                initial={(() => {
                                                    try {
                                                        const m: any = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata;
                                                        return m && m.transcript ? String(m.transcript) : undefined;
                                                    } catch { return undefined; }
                                                })()}
                                                live={liveTranscript}
                                                notify={actions.notify}
                                            />
                                        </div>
                                    </div>
                                ) : (
                                    <a
                                        href={`${msg.mediaPath}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="flex items-center gap-3 p-3 text-xs font-bold text-wa-teal hover:bg-surface-3/60 transition-colors"
                                    >
                                        <Paperclip size={16} />
                                        <span className="truncate max-w-[200px]">{msg.mediaPath.split('-').slice(1).join('-')}</span>
                                    </a>
                                )}
                            </div>
                        )}
                        <p className="text-sm font-medium leading-relaxed mb-1">{msg.content}</p>
                        <div className={`flex items-center justify-end gap-1 ${isSystem ? 'text-wa-sent' : 'text-mut'}`}>
                            <span className="text-[9px] font-black uppercase opacity-60">
                                {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                            {isSystem && (
                                <div className="flex items-center -ml-0.5">
                                    {(msg.status === 'failed' || msg.ack === -1) ? (
                                        <span title={msg.sendError || 'পাঠানো যায়নি'}><AlertCircle size={13} className="text-rose-500" /></span>
                                    ) : msg.status === 'pending' ? (
                                        <span title="পাঠানো হচ্ছে…"><Clock size={12} className="text-mut opacity-80" /></span>
                                    ) : msg.status === 'unconfirmed' ? (
                                        <span title="WhatsApp নিশ্চিত করেনি — ফোনে দেখে নিন"><AlertTriangle size={13} className="text-amber-500" /></span>
                                    ) : (msg.status === 'read' || msg.status === 'played' || (msg.ack && msg.ack >= 3)) ? (
                                        <CheckCheck size={13} className="text-[#34B7F1] drop-shadow-sm" />
                                    ) : (msg.status === 'delivered' || msg.ack === 2) ? (
                                        <CheckCheck size={13} className="text-mut opacity-80" />
                                    ) : (
                                        <Check size={13} className="text-mut opacity-80" />
                                    )}
                                </div>
                            )}
                        </div>
                        {isSystem && (msg.status === 'failed' || msg.ack === -1) && (
                            <div className="mt-1 flex items-center justify-end gap-2 flex-wrap">
                                <span className="text-[10px] text-rose-600 max-w-[220px] truncate" title={msg.sendError || ''}>
                                    পাঠানো যায়নি{msg.sendError ? `: ${msg.sendError}` : ''}
                                </span>
                                <button
                                    onClick={() => actions.retry(msg)}
                                    className="flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-100 text-rose-600 text-[10px] font-bold"
                                >
                                    <RotateCw size={11} /> আবার পাঠান
                                </button>
                            </div>
                        )}
                        {isSystem && msg.status === 'unconfirmed' && (
                            <div className="mt-1 text-right text-[10px] text-amber-600">WhatsApp নিশ্চিত করেনি — আবার পাঠানোর আগে ফোনে দেখে নিন</div>
                        )}
                        {msg.reaction && (
                            <div className={`absolute -bottom-3 ${isSystem ? 'left-2' : 'right-2'} p-1 bg-surface-2 shadow-md rounded-full text-xs animate-bounce`}>
                                {msg.reaction}
                            </div>
                        )}
                    </div>
                </motion.div>
    );
};

export const MessageBubble = React.memo(MessageBubbleImpl);
