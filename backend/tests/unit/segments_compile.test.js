/**
 * Rule-based groups: validation and SQL compilation of core/repositories/segments.js, every field and
 * operator. Pure (no database): pins the readable errors, the normalised rules and the parameterised SQL.
 * Members / preview against real rows are covered in tests/integration/campaign_rules.test.js.
 */
'use strict';

const segments = require('../../core/repositories/segments');

const one = (c, match) => ({ match, conditions: [c] });
const compileOne = (c, offset) => segments.compile(one(c), offset);

describe('validate', () => {
    test('rules shape: missing, not a list, empty, too many', () => {
        expect(() => segments.validate(null)).toThrow(segments.RuleError);
        expect(() => segments.validate('x')).toThrow(/list of conditions/);
        expect(() => segments.validate({ conditions: 'x' })).toThrow(/list of conditions/);
        expect(() => segments.validate({ conditions: [] })).toThrow(/at least one/);
        const many = Array.from({ length: segments.MAX_CONDITIONS + 1 }, () => ({ field: 'tag', op: 'has', value: 'a' }));
        expect(() => segments.validate({ conditions: many })).toThrow(/At most 20/);
        expect(() => segments.validate({ conditions: [null] })).toThrow(/Condition 1: unknown field/);
    });

    test('match is all unless it is exactly any', () => {
        const c = { field: 'stage', op: 'is', value: 'lead' };
        expect(segments.validate({ conditions: [c] }).match).toBe('all');
        expect(segments.validate({ match: 'ANY', conditions: [c] }).match).toBe('all');
        expect(segments.validate({ match: 'any', conditions: [c] }).match).toBe('any');
    });

    test('tag: normalised word; empty after cleaning is refused', () => {
        expect(segments.validate(one({ field: 'tag', op: 'not_has', value: '  Price-Asked  now ' })).conditions[0])
            .toEqual({ field: 'tag', op: 'not_has', value: 'price_asked_now' });
        expect(() => segments.validate(one({ field: 'tag', op: 'has', value: '!!!' }))).toThrow(/tag is required/);
        expect(() => segments.validate(one({ field: 'tag', op: 'has' }))).toThrow(/tag is required/);
    });

    test('stage / city: trimmed text, required, at most 100 characters', () => {
        expect(segments.validate(one({ field: 'city', op: 'contains', value: ' Dhaka ' })).conditions[0].value).toBe('Dhaka');
        expect(() => segments.validate(one({ field: 'stage', op: 'is' }))).toThrow(/Condition 1: value is required/);
        expect(() => segments.validate(one({ field: 'city', op: 'is', value: 'x'.repeat(101) }))).toThrow(/max 100/);
    });

    test('campaign: optional campaign id and days, each a positive whole number in range', () => {
        expect(segments.validate(one({ field: 'campaign', op: 'replied' })).conditions[0]).toEqual({ field: 'campaign', op: 'replied' });
        expect(segments.validate(one({ field: 'campaign', op: 'received', campaign_id: '', days: null })).conditions[0])
            .toEqual({ field: 'campaign', op: 'received' });
        expect(segments.validate(one({ field: 'campaign', op: 'not_read', campaign_id: '7', days: 30 })).conditions[0])
            .toEqual({ field: 'campaign', op: 'not_read', campaign_id: 7, days: 30 });
        expect(() => segments.validate(one({ field: 'campaign', op: 'replied', campaign_id: 0 }))).toThrow(/campaign must be a number/);
        expect(() => segments.validate(one({ field: 'campaign', op: 'replied', days: 3651 }))).toThrow(/days must be a number from 1 to 3650/);
    });

    test('order: none needs no value; at_least allows larger counts than day limits', () => {
        expect(segments.validate(one({ field: 'order', op: 'none', value: 'ignored' })).conditions[0]).toEqual({ field: 'order', op: 'none' });
        expect(segments.validate(one({ field: 'order', op: 'at_least', value: 5000 })).conditions[0].value).toBe(5000);
        expect(() => segments.validate(one({ field: 'order', op: 'within_days', value: 5000 }))).toThrow(/1 to 3650/);
        expect(() => segments.validate(one({ field: 'order', op: 'not_within_days', value: 'abc' }))).toThrow(/value must be a number/);
    });

    test('chat / created / group: whole numbers', () => {
        expect(segments.validate(one({ field: 'chat', op: 'silent_for_days', value: '14' })).conditions[0].value).toBe(14);
        expect(segments.validate(one({ field: 'created', op: 'within_days', value: 7 })).conditions[0].value).toBe(7);
        expect(segments.validate(one({ field: 'group', op: 'not_in', value: 3 })).conditions[0].value).toBe(3);
        expect(() => segments.validate(one({ field: 'chat', op: 'wrote_within_days' }))).toThrow(/days must be a number/);
        expect(() => segments.validate(one({ field: 'group', op: 'in', value: -2 }))).toThrow(/group must be a number/);
    });
});

describe('compile', () => {
    test('tag has / not_has', () => {
        expect(compileOne({ field: 'tag', op: 'has', value: 'vip' })).toMatchObject({
            where: "((jsonb_typeof(c.tags) = 'array' AND c.tags ? $1))", params: ['vip'],
        });
        expect(compileOne({ field: 'tag', op: 'not_has', value: 'vip' }).where).toBe("(NOT (jsonb_typeof(c.tags) = 'array' AND c.tags ? $1))");
    });

    test('stage and city', () => {
        expect(compileOne({ field: 'stage', op: 'is', value: 'lead' }).where).toBe('(c.lifecycle_stage = $1)');
        expect(compileOne({ field: 'stage', op: 'is_not', value: 'lead' }).where).toBe('(c.lifecycle_stage IS DISTINCT FROM $1)');
        expect(compileOne({ field: 'city', op: 'is', value: 'Dhaka' }).where).toBe('(lower(c.city) = lower($1))');
        expect(compileOne({ field: 'city', op: 'contains', value: 'Dha' }).where).toBe("(c.city ILIKE '%' || $1 || '%')");
    });

    test('campaign: every operator; scope with and without campaign / days', () => {
        const cond = {
            replied: 'r.replied_at IS NOT NULL',
            read_no_reply: "r.status = 'read' AND r.replied_at IS NULL",
            not_read: "r.status IN ('sent', 'delivered', 'unconfirmed') AND r.replied_at IS NULL",
            received: 'r.sent_at IS NOT NULL',
            opted_out: 'r.opted_out_at IS NOT NULL',
        };
        for (const [op, sql] of Object.entries(cond)) {
            expect(compileOne({ field: 'campaign', op })).toEqual({
                where: `(EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.phone = c.number AND ${sql}))`,
                params: [],
                rules: { match: 'all', conditions: [{ field: 'campaign', op }] },
            });
        }
        const scoped = compileOne({ field: 'campaign', op: 'replied', campaign_id: 9, days: 30 });
        expect(scoped.params).toEqual([9, 9, '30']);
        expect(scoped.where).toContain('(r.campaign_id = $1 OR r.campaign_id IN (SELECT id FROM campaigns WHERE parent_campaign_id = $2))');
        expect(scoped.where).toContain("r.sent_at > now() - ($3 || ' days')::interval");
    });

    test('order: none, at_least, within / not within days', () => {
        const base = "o.customer_number = c.number AND coalesce(o.status, '') NOT IN ('cancelled', 'merged')";
        expect(compileOne({ field: 'order', op: 'none' })).toMatchObject({ where: `(NOT EXISTS (SELECT 1 FROM orders o WHERE ${base}))`, params: [] });
        expect(compileOne({ field: 'order', op: 'at_least', value: 3 })).toMatchObject({ where: `((SELECT count(*) FROM orders o WHERE ${base}) >= $1)`, params: [3] });
        const recent = `EXISTS (SELECT 1 FROM orders o WHERE ${base} AND o.created_at > now() - ($1 || ' days')::interval)`;
        expect(compileOne({ field: 'order', op: 'within_days', value: 14 })).toMatchObject({ where: `(${recent})`, params: ['14'] });
        expect(compileOne({ field: 'order', op: 'not_within_days', value: 14 }).where).toBe(`(NOT ${recent})`);
    });

    test('chat, group, created', () => {
        const wrote = "EXISTS (SELECT 1 FROM messages m WHERE m.number = c.number AND m.type = 'received' AND m.timestamp > now() - ($1 || ' days')::interval)";
        expect(compileOne({ field: 'chat', op: 'wrote_within_days', value: 2 }).where).toBe(`(${wrote})`);
        expect(compileOne({ field: 'chat', op: 'silent_for_days', value: 2 }).where).toBe(`(NOT ${wrote})`);
        const inG = 'EXISTS (SELECT 1 FROM contact_groups cg WHERE cg.contact_id = c.id AND cg.group_id = $1)';
        expect(compileOne({ field: 'group', op: 'in', value: 4 })).toMatchObject({ where: `(${inG})`, params: [4] });
        expect(compileOne({ field: 'group', op: 'not_in', value: 4 }).where).toBe(`(NOT ${inG})`);
        expect(compileOne({ field: 'created', op: 'within_days', value: 7 })).toMatchObject({ where: "(c.created_at > now() - ($1 || ' days')::interval)", params: ['7'] });
    });

    test('several conditions: AND for all, OR for any; numbering continues after the offset', () => {
        const conditions = [{ field: 'stage', op: 'is', value: 'lead' }, { field: 'group', op: 'in', value: 2 }];
        expect(segments.compile({ conditions }).where).toBe('(c.lifecycle_stage = $1 AND EXISTS (SELECT 1 FROM contact_groups cg WHERE cg.contact_id = c.id AND cg.group_id = $2))');
        const any = segments.compile({ match: 'any', conditions }, 3);
        expect(any.where).toBe('(c.lifecycle_stage = $4 OR EXISTS (SELECT 1 FROM contact_groups cg WHERE cg.contact_id = c.id AND cg.group_id = $5))');
        expect(any.params).toEqual(['lead', 2]);
    });

    test('invalid rules throw before any SQL is built', () => {
        expect(() => segments.compile({ conditions: [{ field: 'stage', op: 'is', value: "x'; DROP TABLE customers; --" }] })).not.toThrow();
        expect(segments.compile({ conditions: [{ field: 'stage', op: 'is', value: "x'; DROP" }] }).where).not.toContain('DROP');
        expect(() => segments.compile({ conditions: [{ field: 'raw', op: 'is', value: '1=1' }] })).toThrow(/unknown field/);
    });
});
