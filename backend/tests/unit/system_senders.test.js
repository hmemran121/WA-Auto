// F8 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): WhatsApp's own system account (0@c.us) sent a message, the AI
// auto-reply answered it and the outbox sent the reply to 0@c.us. isWhatsAppSystemId tells such ids apart from
// people; the hub never stores, answers or sends to them.
const { isWhatsAppSystemId } = require('../../core/messaging/system-senders');

test.each([
    ['0@c.us', true], // WhatsApp's system account (security codes, notices)
    ['0', true],
    ['0@s.whatsapp.net', true],
    ['status@broadcast', true],
    ['123456@c.us', true], // too short to be a phone number
    ['1234567@c.us', false], // shortest real numbers (country code + 4 digits) have 7 digits
    ['8801715049481@c.us', false],
    ['8801715049481', false],
    ['3762408186068@lid', false],
    ['65184752214261@lid', false],
    ['120363012345678901@g.us', false], // groups are not system ids (other rules decide about them)
    ['', false],
    [null, false],
    [undefined, false],
])('%p -> %p', (id, expected) => {
    expect(isWhatsAppSystemId(id)).toBe(expected);
});
