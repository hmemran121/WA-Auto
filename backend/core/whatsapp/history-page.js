/**
 * history-page.js — the worker's page code that reads a chat's messages from WhatsApp Web (history / older
 * messages). Moved out of whatsapp-service.js (F10, docs/plan/SCHEDULE_TEST.md) so a test can run it against
 * a fake `window.Store`.
 *
 * The function is serialised into the page by puppeteer (`client.pupPage.evaluate(fetchHistoryInPage, …)`):
 * it must not reference anything outside its own body.
 */
'use strict';
/* istanbul ignore file -- page code: serialised into WhatsApp Web, coverage counters cannot follow it */

async function fetchHistoryInPage(targetJid, phoneNum, reqBeforeId, reqBeforeTimestamp, reqLimit) {
    try {
        if (!window.Store?.Chat) return { success: false, reason: 'Store not ready' };

        // F10: a chat or message belongs to this request only when its user is EXACTLY the asked number or the
        // asked JID's user (never a substring: WhatsApp's own chat 0@c.us has the user "0", which is "in" almost
        // every number, group and LID, and its notices landed in customers' chats).
        const targetUser = String(targetJid || '').split('@')[0];
        const isAskedUser = (user) => !!user && (user === phoneNum || user === targetUser);

        // 1. Locate Chat across all candidate identifiers
        let c = null;
        const candidates = [
            targetJid,
            phoneNum ? `${phoneNum}@c.us` : null
        ].filter(Boolean);

        for (const cand of candidates) {
            try {
                const wid = window.Store.WidFactory.createWid(cand);
                c = window.Store.Chat.get(wid);
                if (c) break;
                if (window.Store.LidUtils && !cand.endsWith('@lid')) {
                    const alt = window.Store.LidUtils.getCurrentLid(wid);
                    if (alt) {
                        c = window.Store.Chat.get(alt);
                        if (c) break;
                    }
                }
            } catch (e) {}
        }

        // Scan models array if still not found
        if (!c && window.Store?.Chat?.getModelsArray) {
            const models = window.Store.Chat.getModelsArray();
            c = models.find(m => {
                if (!m || m.isGroup) return false;
                const widStr = m.id?._serialized || (typeof m.id?.toString === 'function' ? m.id.toString() : '');
                if (widStr === targetJid) return true;
                const u = m.id?.user;
                if (isAskedUser(u)) return true;
                if (widStr.endsWith('@lid') && window.Store?.LidUtils) {
                    try {
                        const pn = window.Store.LidUtils.getPhoneNumber(m.id);
                        if (isAskedUser(pn?.user)) return true;
                    } catch (e) {}
                }
                return false;
            });
        }

        // As a last resort, try findOrCreateLatestChat
        if (!c && window.Store.FindOrCreateChat) {
            try {
                const wid = window.Store.WidFactory.createWid(targetJid);
                c = (await window.Store.FindOrCreateChat.findOrCreateLatestChat(wid))?.chat;
            } catch (e) {}
        }

        // Helper to serialize message ID consistently
        const getSerializedId = (m) => {
            if (!m) return null;
            if (typeof m.id?.toString === 'function') {
                const s = m.id.toString();
                if (s && s !== '[object Object]') return s;
            }
            if (m.id?._serialized) return m.id._serialized;
            if (m.id?.remote && m.id?.id) {
                const fromMe = !!m.id.fromMe;
                const rem = m.id.remote._serialized || (typeof m.id.remote.toString === 'function' ? m.id.remote.toString() : m.id.remote);
                return `${fromMe}_${rem}_${m.id.id}`;
            }
            return m.id?.id || null;
        };

        const IGNORED_TYPES = new Set([
            'e2e_notification',
            'protocol',
            'reaction',
            'ciphertext',
            'call_log',
            'gp2',
            'broadcast_notification',
            'notification_template'
        ]);

        const isValidMessage = (m) => {
            if (!m || m.isNotification) return false;
            if (m.type && IGNORED_TYPES.has(m.type)) return false;
            return true;
        };

        // Compute target timestamp in seconds (if provided)
        let targetSec = null;
        if (reqBeforeTimestamp) {
            targetSec = typeof reqBeforeTimestamp === 'number'
                ? (reqBeforeTimestamp > 1e11 ? Math.floor(reqBeforeTimestamp / 1000) : reqBeforeTimestamp)
                : Math.floor(new Date(reqBeforeTimestamp).getTime() / 1000);
            if (isNaN(targetSec)) targetSec = null;
        }

        const findAnchorIndex = (list) => {
            if (!reqBeforeId && targetSec === null) return -1;
            if (reqBeforeId) {
                const stanza = String(reqBeforeId).includes('_') ? String(reqBeforeId).split('_').pop() : String(reqBeforeId);
                const idx = list.findIndex(m => {
                    const sId = getSerializedId(m);
                    return sId === reqBeforeId || m.id?.id === reqBeforeId || m.id?.id === stanza || (sId && sId.includes(stanza));
                });
                if (idx !== -1) return idx;
            }
            if (targetSec !== null) {
                const idx = list.findIndex(m => (m.t || 0) >= targetSec);
                if (idx !== -1) return idx;
            }
            return -1;
        };

        const loadErrors = []; // reported in the debug meta (a failure is not 'end of chat')
        // 2. Open chat bottom to trigger lazy load in WhatsApp Web if not loaded
        if (c && window.Store.Cmd?.openChatBottom) {
            try {
                await window.Store.Cmd.openChatBottom({ chat: c });
                await new Promise(r => setTimeout(r, 600));
            } catch (e) {}
        }

        // 3. Robust Adaptive Historical Loading via WhatsApp Web Stores
        if (c) {
            const loadEarlier = async (chat) => {
                try {
                    // Current WhatsApp Web (whatsapp-web.js v1.34.8 uses this)
                    const mod = typeof window.require === 'function' ? window.require('WAWebChatLoadMessages') : null;
                    if (mod && typeof mod.loadEarlierMsgs === 'function') {
                        const res = await mod.loadEarlierMsgs({ chat });
                        if (Array.isArray(res)) return res.length;
                        if (res && Array.isArray(res.msgs)) return res.msgs.length;
                        return 0;
                    }
                } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                try {
                    if (window.Store.ConversationMsgs?.loadEarlierMsgs) {
                        // Official whatsapp-web.js signature: (chat, chat.msgs)
                        const res = await window.Store.ConversationMsgs.loadEarlierMsgs(chat, chat.msgs);
                        if (Array.isArray(res)) return res.length;
                        if (res && Array.isArray(res.msgs)) return res.msgs.length;
                        if (res && typeof res === 'object') return 1;
                    }
                } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                try {
                    if (typeof chat.loadEarlierMsgs === 'function') {
                        const res = await chat.loadEarlierMsgs();
                        if (Array.isArray(res)) return res.length;
                        if (res && Array.isArray(res.msgs)) return res.msgs.length;
                        return 1;
                    }
                } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                try {
                    if (window.Store.ConversationMsgs?.loadEarlierMsgs) {
                        const res = await window.Store.ConversationMsgs.loadEarlierMsgs({ chat });
                        if (Array.isArray(res)) return res.length;
                        if (res && Array.isArray(res.msgs)) return res.msgs.length;
                    }
                } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                return 0;
            };

            const shouldLoadMore = () => {
                const rawList = c.msgs?.getModelsArray ? c.msgs.getModelsArray() : (Array.isArray(c.msgs) ? c.msgs : []);
                const filteredList = rawList.filter(isValidMessage);
                filteredList.sort((a, b) => (a.t || 0) - (b.t || 0));

                if (reqBeforeId || targetSec !== null) {
                    const anchorIdx = findAnchorIndex(filteredList);
                    if (anchorIdx === -1) {
                        // Anchor not in memory yet (older than memory); need to load earlier
                        return true;
                    }
                    // Anchor found; need to load until we have enough messages before anchor
                    return anchorIdx < reqLimit;
                }

                // No anchor: load until we have sufficient messages in memory
                return filteredList.length < reqLimit;
            };

            let attempts = 0;
            const maxAttempts = (reqBeforeId || targetSec !== null) ? 12 : 6;
            let consecutiveZero = 0;

            while (attempts < maxAttempts && shouldLoadMore()) {
                attempts++;
                const loaded = await loadEarlier(c);
                if (loaded === 0) {
                    consecutiveZero++;
                    if (consecutiveZero >= 4) break; // Reached beginning of chat on WA
                } else {
                    consecutiveZero = 0;
                }
                await new Promise(r => setTimeout(r, 250));
            }
        }

        // 4. Gather messages from c.msgs and Store.Msg cache
        const msgMap = new Map();

        // Ingest c.msgs
        if (c && c.msgs) {
            const list = c.msgs.getModelsArray ? c.msgs.getModelsArray() : (Array.isArray(c.msgs) ? c.msgs : []);
            for (const m of list) {
                if (!isValidMessage(m)) continue;
                const sId = getSerializedId(m);
                if (sId) msgMap.set(sId, m);
            }
        }

        // Ingest matching Store.Msg
        if (window.Store.Msg?.getModelsArray) {
            const allStoreMsgs = window.Store.Msg.getModelsArray();
            const chatJidStr = c?.id?._serialized || (typeof c?.id?.toString === 'function' ? c.id.toString() : '');
            for (const m of allStoreMsgs) {
                if (!isValidMessage(m) || !m.id) continue;
                const rem = m.id.remote?._serialized || (typeof m.id.remote?.toString === 'function' ? m.id.remote.toString() : m.id.remote) || '';
                const remUser = m.id.remote?.user || '';
                if ((chatJidStr && rem === chatJidStr) || isAskedUser(remUser)) {
                    const sId = getSerializedId(m);
                    if (sId && !msgMap.has(sId)) {
                        msgMap.set(sId, m);
                    }
                }
            }
        }

        let msgs = Array.from(msgMap.values());
        // Sort ASC chronologically by timestamp
        msgs.sort((a, b) => (a.t || 0) - (b.t || 0));

        // Filter before anchor if scrolling up
        if (reqBeforeId || targetSec !== null) {
            const anchorIdx = findAnchorIndex(msgs);
            if (anchorIdx > 0) {
                msgs = msgs.slice(0, anchorIdx);
            } else if (anchorIdx === 0) {
                // Anchor is the earliest message in chat
                msgs = [];
            } else if (targetSec !== null) {
                msgs = msgs.filter(m => (m.t || 0) < targetSec);
            }
        }

        if (msgs.length > reqLimit) {
            msgs = msgs.slice(msgs.length - reqLimit);
        }

        const results = [];
        for (const m of msgs) {
            let status = 'sent';
            if (m.ack === -1) status = 'failed';
            else if (m.ack === 1) status = 'sent';
            else if (m.ack === 2) status = 'delivered';
            else if (m.ack >= 3) status = 'read';
            if (!m.id?.fromMe) status = 'read';

            const sId = getSerializedId(m);

            const mType = m.type || (m.hasMedia ? 'media' : 'chat');

            // Comprehensive text extraction: covers chat, captions, and fallback labels.
            // F11: for a photo / video / sticker / location WhatsApp Web keeps a JPEG / PNG / WebP thumbnail
            // (base64) in `body` and the caption in `caption`; the thumbnail is never the text (same rule as
            // cleanBody() in whatsapp-service.js for live messages).
            let body = typeof m.body === 'string' ? m.body.trim() : '';
            const isMediaMsg = !!m.hasMedia || ['image', 'video', 'sticker', 'audio', 'ptt', 'document', 'location'].includes(mType);
            const looksLikeData = /^(\/9j\/|iVBORw0KGgo|UklGR)[A-Za-z0-9+/=\s]{200,}$/.test(body) || (body.length > 1000 && !/\s/.test(body));
            if (isMediaMsg && looksLikeData) body = '';
            let text = body || m.caption || m.text || '';
            if (typeof text !== 'string') text = String(text || '');
            text = text.trim();
            if (!text) {
                switch (mType) {
                    case 'image':
                        text = '📷 Photo';
                        break;
                    case 'video':
                        text = '🎥 Video';
                        break;
                    case 'audio':
                    case 'ptt':
                        text = '🎵 Voice message';
                        break;
                    case 'document':
                        text = m.filename ? `📄 ${m.filename}` : '📄 Document';
                        break;
                    case 'sticker':
                        text = '🏷️ Sticker';
                        break;
                    case 'location':
                        text = '📍 Location';
                        break;
                    case 'vcard':
                    case 'multi_vcard':
                        text = m.vcardFormattedName ? `👤 Contact: ${m.vcardFormattedName}` : '👤 Contact';
                        break;
                    default:
                        break;
                }
            }

            // Strictly reject empty phantom bubbles
            if (!text && !m.hasMedia) {
                continue;
            }

            results.push({
                whatsappId: sId,
                from: m.id?.fromMe ? 'me' : phoneNum,
                to: m.id?.fromMe ? phoneNum : 'me',
                text: text || '💬 Message',
                timestamp: m.t || Math.floor(Date.now() / 1000),
                fromMe: !!m.id?.fromMe,
                type: m.id?.fromMe ? 'sent' : 'received',
                status,
                ack: m.ack !== undefined ? m.ack : (m.id?.fromMe ? (status === 'read' ? 3 : (status === 'delivered' ? 2 : 1)) : 3),
                hasMedia: !!m.hasMedia,
                mediaType: m.mimetype || null,
                filename: m.filename || null,
                authorJid: m.author?._serialized || m.id?.participant?._serialized || null,
                authorName: m.notifyName || m.senderObj?.pushname || null
            });
        }

        const debugMeta = {
            cFound: !!c,
            cId: c?.id?._serialized,
            cMsgsCount: c?.msgs?.length,
            // 0 = the phone has older messages that WhatsApp Web has not received yet
            endOfHistoryTransferType: c?.endOfHistoryTransferType,
            loadErrors: loadErrors.slice(0, 3),
            returnedCount: results.length
        };

        return { success: true, messages: results, debug: debugMeta };
    } catch (err) {
        return { success: false, reason: err.message || String(err) };
    }
}

module.exports = { fetchHistoryInPage };
