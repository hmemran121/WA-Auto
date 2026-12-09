/**
 * F10 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): the worker's history page code against a fake `window.Store`.
 * It matched chats and cached messages by substring (`targetJid.includes(user)`), so WhatsApp's own chat
 * `0@c.us` (user "0") "matched" almost every number, group and LID: its notices (Meta ads, a promo video)
 * were stored in customers' chats and in a group on the live app.
 */
'use strict';

const { fetchHistoryInPage } = require('../../core/whatsapp/history-page');

const wid = (s) => {
    const [user, server] = s.split('@');
    return { user, server, _serialized: s, toString: () => s };
};
const msg = (remote, stanza, body, t, extra = {}) => {
    const serialized = `false_${remote}_${stanza}`;
    return { id: { fromMe: false, remote: wid(remote), id: stanza, _serialized: serialized, toString: () => serialized }, body, t, type: 'chat', ack: 3, ...extra };
};
const chat = (jid, msgs, extra = {}) => ({
    id: wid(jid), isGroup: jid.endsWith('@g.us'), msgs: { getModelsArray: () => msgs, length: msgs.length }, ...extra,
});

const SYSTEM = chat('0@c.us', [msg('0@c.us', 'ADS1', 'Create a holiday ad to discover new customers', 100)]);
const LID = '3762408186068';
const PHONE = '8801724701657';
const GROUP = '120363426868963398';

/** Store with the given chats (in this order); `lidToPhone` maps a LID chat to its phone number. */
const setStore = (chats, { lidToPhone = {}, extraCached = [] } = {}) => {
    const byJid = new Map(chats.map((c) => [c.id._serialized, c]));
    const cached = chats.flatMap((c) => c.msgs.getModelsArray()).concat(extraCached);
    global.window = {
        Store: {
            Chat: { get: (w) => byJid.get(w._serialized) || null, getModelsArray: () => chats },
            Msg: { getModelsArray: () => cached },
            WidFactory: { createWid: wid },
            LidUtils: {
                getCurrentLid: () => null,
                getPhoneNumber: (w) => (lidToPhone[w._serialized] ? wid(lidToPhone[w._serialized]) : null),
            },
        },
    };
};
const bodies = (r) => r.messages.map((m) => m.text);
const ids = (r) => r.messages.map((m) => m.whatsappId);

afterEach(() => { delete global.window; });

test('a 13-digit LID kept as a number never opens WhatsApp\'s 0@c.us chat', async () => {
    setStore([SYSTEM]);
    const r = await fetchHistoryInPage(`${LID}@c.us`, LID, null, null, 50);
    expect(r.success).toBe(true);
    expect(r.debug.cId).not.toBe('0@c.us');
    expect(r.messages).toEqual([]);
});

test('that number finds its own LID chat, even when 0@c.us comes first', async () => {
    setStore([SYSTEM, chat(`${LID}@lid`, [msg(`${LID}@lid`, 'L1', 'hello', 200)])]);
    const r = await fetchHistoryInPage(`${LID}@c.us`, LID, null, null, 50);
    expect(r.debug.cId).toBe(`${LID}@lid`);
    expect(bodies(r)).toEqual(['hello']);
});

test('a customer found by phone number through its LID, not 0@c.us listed before it', async () => {
    const extra = msg(`${PHONE}@c.us`, 'P1', 'sent before the LID switch', 150);
    setStore([SYSTEM, chat(`${LID}@lid`, [msg(`${LID}@lid`, 'L1', 'hello', 200)])], {
        lidToPhone: { [`${LID}@lid`]: `${PHONE}@c.us` }, extraCached: [extra],
    });
    const r = await fetchHistoryInPage(`${PHONE}@c.us`, PHONE, null, null, 50);
    expect(r.debug.cId).toBe(`${LID}@lid`);
    // the same person's messages under the phone number are kept
    expect(bodies(r)).toEqual(['sent before the LID switch', 'hello']);
});

test('a chat found directly gets only its own messages, not 0@c.us\'s from the message cache', async () => {
    setStore([SYSTEM, chat(`${LID}@lid`, [msg(`${LID}@lid`, 'L1', 'hello', 200), msg(`${LID}@lid`, 'L2', 'price?', 300)])]);
    const r = await fetchHistoryInPage(`${LID}@lid`, PHONE, null, null, 50);
    expect(r.debug.cId).toBe(`${LID}@lid`);
    expect(bodies(r)).toEqual(['hello', 'price?']);
    expect(ids(r).some((id) => id.includes('0@c.us'))).toBe(false);
});

test('a group gets only its own messages', async () => {
    setStore([SYSTEM, chat(`${GROUP}@g.us`, [msg(`${GROUP}@g.us`, 'G1', 'group news', 200)])]);
    const r = await fetchHistoryInPage(`${GROUP}@g.us`, GROUP, null, null, 50);
    expect(r.debug.cId).toBe(`${GROUP}@g.us`);
    expect(bodies(r)).toEqual(['group news']);
});

test('a number is not matched by a chat whose number only contains it or is contained in it', async () => {
    setStore([chat('17247016@c.us', [msg('17247016@c.us', 'S1', 'shorter number', 100)]),
        chat(`${PHONE}9@c.us`, [msg(`${PHONE}9@c.us`, 'S2', 'longer number', 100)])]);
    const r = await fetchHistoryInPage(`${PHONE}@c.us`, PHONE, null, null, 50);
    expect(r.messages).toEqual([]);
});

describe('F11: a photo / video keeps its JPEG thumbnail (base64) in `body`; history never stores it as text', () => {
    const THUMB = `/9j/4AAQSkZJRgABAQAAAQABAAD/${'A'.repeat(2600)}`;
    const PNG = `iVBORw0KGgoAAAANSUhEUgAA${'B'.repeat(400)}`;
    const G = `${GROUP}@g.us`;
    const media = (stanza, type, body, t, extra = {}) => msg(G, stanza, body, t, { type, hasMedia: type !== 'location', ...extra });

    test('no caption: the label, not the thumbnail', async () => {
        setStore([chat(G, [
            media('M1', 'image', THUMB, 201),
            media('M2', 'video', THUMB, 202),
            media('M3', 'sticker', PNG, 203),
            media('M4', 'location', THUMB, 204),
        ])]);
        const r = await fetchHistoryInPage(G, GROUP, null, null, 50);
        expect(bodies(r)).toEqual(['📷 Photo', '🎥 Video', '🏷️ Sticker', '📍 Location']);
    });

    test('with a caption: the caption', async () => {
        setStore([chat(G, [media('M5', 'image', THUMB, 205, { caption: 'New stock today' })])]);
        const r = await fetchHistoryInPage(G, GROUP, null, null, 50);
        expect(bodies(r)).toEqual(['New stock today']);
    });

    test('text messages are unchanged, even one that starts like base64', async () => {
        setStore([chat(G, [msg(G, 'T1', '/9j/ is how a JPEG starts in base64', 206), msg(G, 'T2', 'hello', 207)])]);
        const r = await fetchHistoryInPage(G, GROUP, null, null, 50);
        expect(bodies(r)).toEqual(['/9j/ is how a JPEG starts in base64', 'hello']);
    });
});
