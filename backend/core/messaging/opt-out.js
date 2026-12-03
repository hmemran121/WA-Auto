'use strict';
/**
 * Opt-out (2026-12-03): a customer who replies "STOP" / "মেসেজ দিবেন না" / "msg diben na" goes on the send
 * blocklist, so no campaign messages them again. They get one short confirmation; the AI does not answer that
 * message. Anything they write later is answered as usual (the blocklist only stops campaigns).
 *
 * Only a SHORT message that is, as a whole, a stop request counts. A bare "না" / "no" is not one: in a sales
 * chat it is usually an answer ("না, ২ কেজি লাগবে").
 */

const CONFIRMATION = 'ঠিক আছে, আপনাকে আর কোনো প্রচারমূলক মেসেজ পাঠানো হবে না। কোনো প্রয়োজনে যেকোনো সময় এখানে মেসেজ দিন। ধন্যবাদ।';
const MAX_LENGTH = 60;

const normalize = (text) => String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\p{Extended_Pictographic}|️|‍/gu, ' ')
    .replace(/[.,!?।'"’‘`~*_\-–—:;()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const TAIL = '(?: (?:please|plz|pls|প্লিজ|প্লীজ|thanks|thank you|ধন্যবাদ))*';
const MSG_BN = '(?:মেসেজ|ম্যাসেজ|মেসেজ|মেসেস|ম্যাসেস|এসএমএস|এস এম এস|sms|msg|message|messages)';
const MSG_EN = '(?:msg|msgs|message|messages|massage|sms|mesej|text|texts)';

const PATTERNS = [
    // English
    new RegExp(`^(?:please )?(?:stop|unsubscribe|opt ?out|stop all|stop it|stop ${MSG_EN}|stop sending(?: me)?(?: ${MSG_EN})?)${TAIL}$`),
    new RegExp(`^(?:please )?(?:dont|don t|do not) (?:send|text|message|msg)(?: me)?(?: any ?more| again| more)?(?: ${MSG_EN})?(?: any ?more| again)?${TAIL}$`),
    // Bangla: "আর মেসেজ দিবেন না", "আমাকে মেসেজ পাঠাবেন না"
    new RegExp(`^(?:আমাকে |আমার নাম্বারে |এই নাম্বারে )?(?:আর )?(?:কোনো |কোন )?${MSG_BN}(?: আর)? (?:দিবেন|দিয়েন|দিয়েন|দেবেন|দিও|দিবা|পাঠাবেন|পাঠাইয়েন|পাঠাইবেন|পাঠাবে|পাঠিও|করবেন) না${TAIL}$`),
    // Bangla: "বন্ধ করুন", "মেসেজ বন্ধ করেন"
    new RegExp(`^(?:${MSG_BN} )?বন্ধ (?:করুন|করেন|করো|কর|করবেন|করে দিন|করে দেন|করে দাও)${TAIL}$`),
    /^স্টপ(?: করুন| করেন)?$/,
    // Banglish: "ar msg diben na"
    new RegExp(`^(?:amake )?(?:ar |r )?(?:kono )?${MSG_EN}(?: ar| r)? (?:diben|dien|diyen|diyo|dio|dben|deben|pathaben|pathaiyen|korben) na${TAIL}$`),
    new RegExp(`^(?:${MSG_EN} )?bondho (?:korun|koren|koro|kor)${TAIL}$`),
];

/** True when the whole message is a request to stop receiving messages. */
const isOptOutMessage = (text) => {
    if (typeof text !== 'string' || text.length > MAX_LENGTH * 2) return false;
    const t = normalize(text);
    if (!t || t.length > MAX_LENGTH) return false;
    return PATTERNS.some((re) => re.test(t));
};

/**
 * Handles an incoming message. Returns true when it was an opt-out (the caller then skips the AI reply).
 * deps: { db, io } — db.isNumberBlocked, db.addToSendBlocklist, db.addOutgoingQueue.
 */
const handleIncomingOptOut = async ({ db, io }, { cleanFrom, text }) => {
    if (!cleanFrom || !isOptOutMessage(text)) return false;
    let already = null;
    try { already = await db.isNumberBlocked(cleanFrom); } catch (e) { /* table missing: treat as new */ }
    try {
        await db.addToSendBlocklist(cleanFrom, 'opt_out', String(text).slice(0, 200));
    } catch (e) {
        console.error('[OptOut] Could not save opt-out for', cleanFrom, e.message);
        return false; // not saved: let the normal reply path run
    }
    console.log(`[OptOut] 🛑 ${cleanFrom} opted out of campaigns ("${String(text).slice(0, 40)}")`);
    if (typeof db.markCampaignOptOut === 'function') await db.markCampaignOptOut(cleanFrom).catch(() => { });
    if (typeof db.addCustomerTags === 'function') await db.addCustomerTags(cleanFrom, ['opted_out']).catch(() => { });
    if (io) io.emit('contact_opted_out', { number: cleanFrom, text: String(text).slice(0, 200) });
    if (!already || already.reason !== 'opt_out') {
        try {
            await db.addOutgoingQueue(`${cleanFrom}@c.us`, CONFIRMATION, null, {}, { customer_number: cleanFrom, kind: 'opt_out_confirmation' });
        } catch (e) {
            console.error('[OptOut] Could not queue the confirmation:', e.message);
        }
    }
    return true;
};

module.exports = { isOptOutMessage, handleIncomingOptOut, normalize, CONFIRMATION };
