// The daily rates screen also changes the price of each size (variants), which is what the AI quotes and orders
// use. Stock lives in the same JSON, so only the price may be touched.
const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'রেট টেস্ট মাছ';
let api; let id;
const row = async (pid = id) => (await testQuery('SELECT price, stock_quantity, variants FROM intelligent_product_catalog WHERE id = $1', [pid])).rows[0];
const add = async (variants, tenant = '00000000-0000-0000-0000-000000000001') => (await testQuery(
    "INSERT INTO intelligent_product_catalog (tenant_id, name, price, stock_quantity, variants) VALUES ($1, $2, '650', 15, $3) RETURNING id",
    [tenant, NAME, JSON.stringify(variants)])).rows[0].id;
const put = (rates) => api.put('/api/v1/fish/catalog/rates').send({ rates });
const cleanup = () => testQuery('DELETE FROM intelligent_product_catalog WHERE name = $1', [NAME]);

beforeAll(async () => { api = await authedRequest(app); });
beforeEach(async () => {
    await cleanup();
    id = await add({ note: 'kept', items: [{ name: '১-২ কেজি', price: '350', stock: 10, sku: 'a' }, { type: '২-৩ কেজি', price: '480', stock: 5 }] });
});
afterAll(cleanup);

test('the catalog lists each size with its price', async () => {
    const res = await api.get('/api/v1/fish/catalog');
    expect(res.body.data.catalog.find((p) => p.id === id).sizes).toEqual([{ name: '১-২ কেজি', price: '350' }, { name: '২-৩ কেজি', price: '480' }]);
});

test('size prices change; stock and every other field stay; no stock movement is recorded', async () => {
    const moves = async () => Number((await testQuery('SELECT count(*) AS n FROM stock_movements WHERE product_id = $1', [id])).rows[0].n);
    const before = await moves();
    const res = await put([{ id, price: '700', sizes: [{ name: '২-৩ কেজি', price: '500' }] }]);
    expect(res.status).toBe(200);
    expect(await row()).toMatchObject({ price: '700', stock_quantity: 15, variants: {
        note: 'kept', items: [{ name: '১-২ কেজি', price: '350', stock: 10, sku: 'a' }, { type: '২-৩ কেজি', price: '500', stock: 5 }] } });
    expect(await moves()).toBe(before);
});

test('only a size price: the base price stays; the old { id, price } call still works; array variants keep their shape', async () => {
    expect((await put([{ id, sizes: [{ name: '১-২ কেজি', price: 360 }] }])).status).toBe(200);
    expect(await row()).toMatchObject({ price: '650', variants: { items: [{ price: '360' }, { price: '480' }] } });
    expect((await put([{ id, price: '660' }])).status).toBe(200);
    expect(await row()).toMatchObject({ price: '660', variants: { items: [{ price: '360' }, { price: '480' }] } });
    const list = await add([{ name: 'A', price: '1', stock: 2 }]);
    expect((await put([{ id: list, sizes: [{ name: 'A', price: '9' }] }])).status).toBe(200);
    expect((await row(list)).variants).toEqual([{ name: 'A', price: '9', stock: 2 }]);
});

test('a product without a tenant is listed, so it is updated too', async () => {
    const pid = await add([], null);
    expect((await put([{ id: pid, price: '99' }])).status).toBe(200);
    expect((await row(pid)).price).toBe('99');
});

test.each([
    ['an unknown size', (pid) => [{ id: pid, price: '700', sizes: [{ name: '৯ কেজি', price: '5' }] }], 409],
    ['a product that is gone', (pid) => [{ id: pid, price: '700' }, { id: 2000000000, price: '5' }], 409],
    ['an empty price', (pid) => [{ id: pid, price: '700', sizes: [{ name: '১-২ কেজি', price: '' }] }], 400],
    ['a zero price', (pid) => [{ id: pid, price: '0' }], 400],
    ['a price that is not a number', (pid) => [{ id: pid, price: 'abc' }], 400],
])('%s: refused, and nothing at all is saved', async (_, rates, status) => {
    const before = await row();
    const res = await put(rates(id));
    expect(res.status).toBe(status);
    expect(res.body.error).toEqual(expect.any(String));
    expect(await row()).toEqual(before);
});

test('two sizes with the same name are not guessed between', async () => {
    const pid = await add([{ name: 'A', price: '1' }, { name: 'A', price: '2' }]);
    expect((await put([{ id: pid, sizes: [{ name: 'A', price: '9' }] }])).status).toBe(409);
});
