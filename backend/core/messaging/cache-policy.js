'use strict';
/**
 * Which AI answers may be reused for other customers (2026-12-17).
 *
 * The answer cache is keyed by the question text only. "হ্যাঁ", "দাম কত?" or "এই মাছটি কি আছে?" mean something
 * different in every chat, and the answer may hold a name, an address or an order: customer A's order text went
 * to customer B, and A's name and address were written to B's record. So, default deny:
 *   - the question must stand on its own: a shop topic (delivery, payment, returns, hours, the product list) or
 *     a price / availability question that names a catalog product, and nothing that points back at the chat;
 *   - the answer must come from a chat with no earlier messages and carry nothing about the customer.
 */
const languageNeutralParser = require('../../utils/languageNeutralParser');

const words = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);

/** Words that point back at the chat ("this one", "the previous one", "as you said"). */
const POINTS_BACK = /^(এই|এটা.*|এটি.*|এইটা.*|এগুলো.*|এর|ওই|ঐ|ওটা.*|ওটি.*|ওইটা.*|ওগুলো.*|ওর|সেই|সেটা.*|সেটি.*|সেগুলো.*|তার|তাহলে|আগের.*|আগে|একই|মতো|মত|বললেন|বলেছিলেন|বললাম|it|its|this|that|these|those|them|one|ones|same|previous|earlier|then)$/;

/** Topics whose answer is the same for everybody, without naming a product. */
const SHOP_TOPIC = new RegExp([
    'ডেলিভারি (চার্জ|খরচ|ফি|কত)', 'শিপিং', 'delivery (charge|fee|cost)', 'shipping (charge|fee|cost)',
    'ক্যাশ অন', 'cash on delivery', 'পেমেন্ট', 'payment (method|option)', '(বিকাশ|নগদ) নাম্বার', 'bkash number',
    'রিটার্ন', 'রিফান্ড', 'এক্সচেঞ্জ', '(return|refund|exchange) policy',
    'opening hours', '(দোকান|শপ) (কোথায়|কখন|কয়টা)', 'কয়টা (থেকে|পর্যন্ত)',
    '(কি কি|কী কী) .*(আছে|পাওয়া যায়|বিক্রি)', '(পণ্যের|মাছের) তালিকা', 'price list', 'product list',
].join('|').normalize('NFC'));

const ASKS_PRODUCT = /(দাম|কত|আছে|পাওয়া যা|স্টক|price|cost|available|in stock|do you have)/;

/** Too general to identify a product, even when they are part of a catalog name. */
const GENERIC = new Set(['মাছ', 'মাছের', 'বড়', 'ছোট', 'মাঝারি', 'তাজা', 'ফ্রেশ', 'দেশি', 'নদীর', 'কেজি', 'পিস', 'সাইজ', 'premium', 'fresh', 'fish', 'large', 'small', 'medium', 'size', 'price'].map((w) => w.normalize('NFC')));

const namesProduct = (asked, productNames) => productNames.some((name) => words(name)
    .some((part) => part.length >= 3 && !GENERIC.has(part) && asked.some((w) => w.startsWith(part))));

/** True when the question means the same in every chat. productNames: the catalog's names. */
const isShareableQuestion = (text, productNames = []) => {
    if (!text || !languageNeutralParser.analyzeQueryIntent(text).isStaticFAQ) return false;
    const asked = words(text);
    if (asked.length < 2 || asked.length > 12 || asked.some((w) => POINTS_BACK.test(w))) return false;
    const q = asked.join(' ');
    return SHOP_TOPIC.test(q) || (ASKS_PRODUCT.test(q) && namesProduct(asked, productNames));
};

const ABOUT_AN_ORDER = /(আপনার (আগের |শেষ |বর্তমান )?(অর্ডার|ঠিকানা|নাম্বার|বকেয়া)|your (last |previous )?(order|address|number|due)|order status)/i;

/**
 * True when a model answer holds nothing about the customer it was written for.
 * context: db.getEnhancedConversationContext(); names: what the customer is called.
 */
const isShareableAnswer = (aiResult, { context, names = [] } = {}) => {
    if (!aiResult || !aiResult.reply || aiResult.action || aiResult.handover) return false;
    if (!context || !(context.rawCount <= 1) || context.currentSummary) return false; // the model saw earlier messages
    const extract = (aiResult.intel && aiResult.intel.extract) || {};
    if (extract.name || extract.address || extract.phone || (Array.isArray(extract.items) && extract.items.length)) return false;
    if (ABOUT_AN_ORDER.test(aiResult.reply)) return false;
    const said = words(aiResult.reply);
    return !names.some((name) => words(name).some((part) => part.length >= 2 && said.some((w) => w.startsWith(part))));
};

module.exports = { isShareableQuestion, isShareableAnswer };
