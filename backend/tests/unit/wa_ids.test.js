/**
 * wa-ids: full WhatsApp message ids even when whatsapp-web.js 1.34.6 gets no `id._serialized`.
 */
'use strict';

const { jidToString, serializeMsgId, parseMsgId } = require('../../core/messaging/wa-ids');

test('jidToString handles strings, wid objects and the renamed $1 field', () => {
    expect(jidToString('8801700000000@c.us')).toBe('8801700000000@c.us');
    expect(jidToString({ _serialized: '123@lid' })).toBe('123@lid');
    expect(jidToString({ $1: '456@lid' })).toBe('456@lid');
    expect(jidToString({ user: '8801700000000', server: 'c.us' })).toBe('8801700000000@c.us');
    expect(jidToString(null)).toBeNull();
    expect(jidToString({})).toBeNull();
});

test('serializeMsgId keeps a ready id and builds one when _serialized is missing', () => {
    expect(serializeMsgId('true_1@lid_ABC')).toBe('true_1@lid_ABC');
    expect(serializeMsgId({ _serialized: 'false_2@c.us_X' })).toBe('false_2@c.us_X');
    expect(serializeMsgId({ $1: 'false_3@lid_Y' })).toBe('false_3@lid_Y');
    expect(serializeMsgId({ fromMe: true, remote: { user: '239', server: 'lid' }, id: '3EB0602' }))
        .toBe('true_239@lid_3EB0602');
    expect(serializeMsgId({ fromMe: false, remote: '120363@g.us', id: 'AA', participant: { _serialized: '77@lid' } }))
        .toBe('false_120363@g.us_AA_77@lid');
    // no remote: the bare stanza id is all there is
    expect(serializeMsgId({ id: '3EB0602' })).toBe('3EB0602');
    expect(serializeMsgId(null)).toBeNull();
});

test('parseMsgId is the inverse of serializeMsgId', () => {
    const id = serializeMsgId({ fromMe: true, remote: '239@lid', id: '3EB0602', participant: '77@lid' });
    expect(parseMsgId(id)).toEqual({ serialized: id, stanza: '3EB0602', remote: '239@lid', fromMe: true });
    expect(parseMsgId('false_88017@c.us_A51C')).toEqual({ serialized: 'false_88017@c.us_A51C', stanza: 'A51C', remote: '88017@c.us', fromMe: false });
    expect(parseMsgId('3EB0602')).toEqual({ serialized: null, stanza: '3EB0602', remote: null, fromMe: false });
    expect(parseMsgId('')).toEqual({ serialized: null, stanza: null, remote: null, fromMe: false });
});
