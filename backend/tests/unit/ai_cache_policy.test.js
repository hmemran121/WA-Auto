// One customer's AI answer must never reach another one: only self-contained shop questions are cached.
const { isShareableQuestion, isShareableAnswer } = require('../../core/messaging/cache-policy');

const PRODUCTS = ['ইলিশ মাছ', 'রুই (বড়)', 'Hilsa Premium'];

describe('isShareableQuestion', () => {
    test.each([
        'ইলিশের দাম কত?', 'আজকে ইলিশ মাছের দাম কত?', 'রুই আছে?', 'price of hilsa?', 'ডেলিভারি চার্জ কত?',
        'ক্যাশ অন ডেলিভারি আছে?', 'আজকে কি কি মাছ আছে?', 'what are your opening hours', 'রিটার্ন পলিসি কী?',
    ])('shared: %s', (q) => expect(isShareableQuestion(q, PRODUCTS)).toBe(true));

    test.each([
        'হ্যাঁ', 'জি', 'ok', 'yes', 'ঠিক আছে', 'হ্যাঁ কনফার্ম', 'কনফার্ম করুন', 'hello', // an answer to the last message
        'দাম কত?', 'এই মাছটি কি আছে?', 'বড়টার দাম কত?', 'ওটার ডেলিভারি চার্জ কত?', 'ইলিশ আগেরটার মতো আছে?', 'is it available?', // depends on the chat
        'আমার ইলিশের অর্ডার কই?', 'ইলিশ ২ কেজি কত?', 'মিরপুর ১০, ঢাকা', 'চিংড়ি আছে?', '', null, // personal, maths, address, not in the catalog
    ])('not shared: %s', (q) => expect(isShareableQuestion(q, PRODUCTS)).toBe(false));
});

describe('isShareableAnswer', () => {
    const ok = { reply: 'ইলিশ ১২০০ টাকা কেজি।', handover: false, action: null, intel: { tags: ['x'], extract: { name: null, address: null, items: [] } } };
    const first = { rawCount: 1, currentSummary: '' };
    test('a plain answer to a first message', () => expect(isShareableAnswer(ok, { context: first, names: ['Rahim'] })).toBe(true));
    test.each([
        ['an action', { ...ok, action: 'PLACE_ORDER' }, first],
        ['a handover', { ...ok, handover: true }, first],
        ['an extracted address', { ...ok, intel: { extract: { address: 'Mirpur' } } }, first],
        ['extracted items', { ...ok, intel: { extract: { items: [{ name: 'ইলিশ' }] } } }, first],
        ['the customer\'s name', { ...ok, reply: 'জি Rahim ভাই, আছে।' }, first],
        ['an order', { ...ok, reply: 'আপনার অর্ডার পাঠানো হয়েছে।' }, first],
        ['earlier messages', ok, { rawCount: 4, currentSummary: '' }],
        ['a stored summary', ok, { rawCount: 1, currentSummary: 'lives in Uttara' }],
        ['no context', ok, undefined],
        ['no reply', { reply: '' }, first],
    ])('never with %s', (_, res, context) => expect(isShareableAnswer(res, { context, names: ['Rahim Uddin', null] })).toBe(false));
});
