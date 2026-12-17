// Customers saw the literal word "CompanyName": the WhatsApp worker reads {CompanyName} as a one-option spintax.
const app = require('../../server');
const db = require('../../db');
const { authedRequest } = require('../helpers/auth');

let api; let before; let realIo; let sent;
beforeAll(async () => { api = await authedRequest(app); before = (await db.getBusinessProfile()).company_name ?? null; });
beforeEach(() => {
    realIo = global.io;
    sent = [];
    const room = { emit: (event, data) => sent.push(data) };
    global.io = { ...room, to: () => room };
});
afterEach(() => { global.io = realIo; jest.restoreAllMocks(); });
afterAll(() => db.saveBusinessProfile({ company_name: before }));

const rateSheet = async () => (await api.post('/api/v1/fish/rate-sheet/generate').send({ items: [{ name: 'রুই', retailRate: '450' }] })).body.data;
const reminder = async () => (await api.post('/api/v1/fish/dues/send-reminder').send({ phone: '8801711000009', dueAmount: 500 })).body.data.reminderText;

test('both messages are signed with the name from the business profile', async () => {
    await db.saveBusinessProfile({ company_name: ' Fresh Flow ' });
    const sheet = await rateSheet();
    expect(sheet.businessName).toBe('Fresh Flow');
    expect(sheet.template).toMatch(/\{ধন্যবাদান্তে\|আন্তরিক শুভেচ্ছাসহ\},\n\*Fresh Flow\*$/);
    expect(await reminder()).toMatch(/ধন্যবাদ।\n\*Fresh Flow\*$/);
    expect(sent[0].text).toMatch(/\*Fresh Flow\*$/);
});

test.each([[''], ['   ']])('no name saved (%j): the name line is left out', async (name) => {
    await db.saveBusinessProfile({ company_name: name });
    const sheet = await rateSheet();
    expect(sheet.businessName).toBe('');
    expect(sheet.template).toMatch(/\{ধন্যবাদান্তে\|আন্তরিক শুভেচ্ছাসহ\}$/);
    expect(await reminder()).toMatch(/ধন্যবাদ।$/);
});

test('an unreadable profile does not stop the message', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(require('../../core/repositories/ai-brain'), 'getBusinessProfile').mockRejectedValue(new Error('down'));
    expect(await reminder()).toMatch(/ধন্যবাদ।$/);
});
