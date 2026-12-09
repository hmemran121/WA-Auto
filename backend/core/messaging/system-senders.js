/**
 * system-senders.js — WhatsApp ids that are not a person (pure; used by the hub).
 *
 * F8 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): WhatsApp's own system account (0@c.us: security-code and other
 * notices) sent a message on the live app; the hub showed it as a chat "0", the AI auto-reply answered it and the
 * outbox sent the reply to 0@c.us. Such ids are never shown, answered or sent to (a reply to them is a ban risk).
 *
 * A system id is status@broadcast, or a phone-style id (bare digits, @c.us or @s.whatsapp.net) with fewer digits
 * than any real number: the shortest ones (country code + 4 digits, e.g. St Helena) have 7. Groups, LIDs,
 * channels and broadcast lists are left to the rules that already handle them.
 */
'use strict';

const MIN_PHONE_DIGITS = 7;
const PHONE_DOMAINS = new Set(['c.us', 's.whatsapp.net']);

/** True for WhatsApp system ids such as 0@c.us and status@broadcast; false for people, groups, LIDs and ''. */
const isWhatsAppSystemId = (rawId) => {
    const id = String(rawId == null ? '' : rawId).trim();
    if (!id) return false;
    if (id === 'status@broadcast') return true;
    const at = id.indexOf('@');
    const local = at === -1 ? id : id.slice(0, at);
    const domain = at === -1 ? 'c.us' : id.slice(at + 1);
    if (!PHONE_DOMAINS.has(domain)) return false;
    return /^\d+$/.test(local) && local.length < MIN_PHONE_DIGITS;
};

module.exports = { isWhatsAppSystemId, MIN_PHONE_DIGITS };
