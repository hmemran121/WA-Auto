/**
 * B-7: one crawler frontier row per (process, URL); re-adding a URL updates its status.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

test('addToFrontier upserts by (process, url)', async () => {
    await testQuery("DELETE FROM crawler_frontier WHERE process_id = 'b7-test'");
    const a = await db.addToFrontier('b7-test', 'https://shop.example/p/1', 'pending');
    const b = await db.addToFrontier('b7-test', 'https://shop.example/p/1', 'done');
    expect(b.id).toBe(a.id);
    const rows = (await testQuery("SELECT status FROM crawler_frontier WHERE process_id = 'b7-test'")).rows;
    expect(rows).toEqual([{ status: 'done' }]);
    await testQuery("DELETE FROM crawler_frontier WHERE process_id = 'b7-test'");
});
