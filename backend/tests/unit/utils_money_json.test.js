'use strict';

const { toMoney } = require('../../utils/money');
const { parseJson } = require('../../utils/json');

describe('toMoney', () => {
    test.each([
        [1880, 1880],
        [12.345, 12.35],
        ['৳1880', 1880],
        ['৳ 1,880.50', 1880.5],
        ['Tk 500', 500],
        [' 300 ', 300],
        ['-50', -50],
        ['.5', 0.5],
    ])('%p -> %p', (input, expected) => {
        expect(toMoney(input)).toBe(expected);
    });

    test.each([[null], [undefined], [''], ['abc'], ['1.2.3'], [NaN], [Infinity], ['৳']])('%p -> fallback', (input) => {
        expect(toMoney(input)).toBeNull();
        expect(toMoney(input, 0)).toBe(0);
    });
});

describe('parseJson', () => {
    test('returns already-parsed JSONB values unchanged', () => {
        const arr = [{ name: 'Rui' }];
        const obj = { items: [] };
        expect(parseJson(arr)).toBe(arr);
        expect(parseJson(obj)).toBe(obj);
    });

    test('parses JSON text (SQLite / legacy rows)', () => {
        expect(parseJson('[{"a":1}]')).toEqual([{ a: 1 }]);
        expect(parseJson('{"items":[1]}')).toEqual({ items: [1] });
    });

    test('returns the fallback for empty values', () => {
        expect(parseJson(null, [])).toEqual([]);
        expect(parseJson(undefined, [])).toEqual([]);
        expect(parseJson('', [])).toEqual([]);
        expect(parseJson(null)).toBeNull();
    });

    test('still throws on invalid JSON text (call sites keep their own try/catch)', () => {
        expect(() => parseJson('{not json')).toThrow(SyntaxError);
    });
});
