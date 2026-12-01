/**
 * wa-ids.js — WhatsApp message ids in WhatsApp's own string format.
 *
 * Current WhatsApp Web no longer gives whatsapp-web.js 1.34.6 an `id._serialized` (renamed upstream;
 * fixed in 1.34.8). Without a full id, sent messages were stored with bare stanza ids, ACKs missed
 * their message and history created duplicates. Format: "fromMe_remote_stanza[_participant]".
 */
'use strict';

const jidToString = (w) => {
    if (!w) return null;
    if (typeof w === 'string') return w;
    return w._serialized || w.$1 || (w.user && w.server ? `${w.user}@${w.server}` : null);
};

const serializeMsgId = (id) => {
    if (!id) return null;
    if (typeof id === 'string') return id;
    if (id._serialized) return id._serialized;
    if (id.$1) return id.$1;
    const remote = jidToString(id.remote);
    if (!remote || !id.id) return id.id || null;
    const participant = jidToString(id.participant);
    return `${id.fromMe ? 'true' : 'false'}_${remote}_${id.id}${participant ? `_${participant}` : ''}`;
};

/** "false_239..@lid_A51C.." -> { serialized, stanza, remote, fromMe } (inverse of serializeMsgId) */
const parseMsgId = (whatsappId) => {
    const str = String(whatsappId || '');
    const m = str.match(/^(true|false)_([^_]+)_([^_]+)/);
    if (!m) return { serialized: null, stanza: str || null, remote: null, fromMe: false };
    return { serialized: str, stanza: m[3], remote: m[2], fromMe: m[1] === 'true' };
};

module.exports = { jidToString, serializeMsgId, parseMsgId };
