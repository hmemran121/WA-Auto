/**
 * F12 (2026-12-10): WhatsApp also hands out LIDs as short as 13–14 digits (3762408186068 is one, the LID of
 * 8801724701657). isLid knew only 15–17 digits, so the worker treated such a LID as a phone number: it asked
 * WhatsApp for "3762408186068@c.us", history opened the wrong chat (F10), "older messages from the phone"
 * created a fake chat 3762408186068@c.us (Chat.find), and the inbox sync imported it as "+376 2408186068".
 * A 12–14 digit number is a LID when it is not a valid international phone number.
 */
'use strict';

const { isLid, formatNumber } = require('../../utils/phoneFormatter');

describe('isLid', () => {
    test.each([
        ['3762408186068', '13-digit LID seen on the live app'],
        ['65184752214261', '14-digit LID seen on the live app'],
        ['90022631977121', '14-digit LID kept as a customer number'],
        ['3762408186068@lid', 'with its suffix'],
        ['3762408186068@c.us', 'a fake @c.us chat of a LID'],
        ['161654230769691', '15 digits (as before)'],
        ['239723717128268', '15 digits (as before)'],
        ['12345@lid', 'any id with the @lid suffix'],
    ])('%s is a LID (%s)', (id) => {
        expect(isLid(id)).toBe(true);
    });

    test.each([
        ['8801724701657', 'Bangladesh, 13 digits'],
        ['8801340103802', 'Bangladesh (the app\'s own number)'],
        ['+880 1712-345678', 'Bangladesh, formatted'],
        ['8801712345678@c.us', 'Bangladesh, as a WhatsApp id'],
        ['966501234567', 'Saudi Arabia, 12 digits'],
        ['971501234567', 'UAE, 12 digits'],
        ['447911123456', 'UK, 12 digits'],
        ['60123456789', 'Malaysia, 11 digits'],
        ['14155552671', 'US, 11 digits'],
        ['01712345678', 'Bangladesh local format'],
        ['1712345678', 'Bangladesh without the leading 0'],
        ['12345', 'too short to be either'],
        ['', 'empty'],
    ])('%s is not a LID (%s)', (id) => {
        expect(isLid(id)).toBe(false);
    });

    test('non-strings are not LIDs', () => {
        expect(isLid(null)).toBe(false);
        expect(isLid(undefined)).toBe(false);
        expect(isLid(8801724701657)).toBe(false);
    });
});

describe('formatNumber keeps what it returned before', () => {
    test.each([
        ['01712345678', '8801712345678'],
        ['1712345678', '8801712345678'],
        ['+8801712345678', '8801712345678'],
        ['8801724701657', '8801724701657'],
        ['3762408186068', '3762408186068'],
        ['3762408186068@lid', '3762408186068'],
        ['239723717128268', '239723717128268'],
    ])('%s -> %s', (input, out) => {
        expect(formatNumber(input)).toBe(out);
    });
});
