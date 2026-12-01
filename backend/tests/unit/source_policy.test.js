/**
 * WhatsApp sources policy (pure): classification and allow/media rules shared by worker and hub.
 */
'use strict';

const { classifyJid, isAllowed, shouldDownloadMedia, looksLikeGroupKey, DEFAULT_POLICY } = require('../../core/messaging/source-policy');

const G = '120363426868963398@g.us';

test('classifies direct, group, status, channel and broadcast jids', () => {
    expect(classifyJid('8801711000000@c.us')).toMatchObject({ kind: 'direct', chatKey: '8801711000000' });
    expect(classifyJid('239723717128268@lid')).toMatchObject({ kind: 'direct' });
    expect(classifyJid(G)).toMatchObject({ kind: 'group', chatKey: '120363426868963398' });
    expect(classifyJid('8801711000000-1600000000@g.us')).toMatchObject({ kind: 'group', chatKey: '8801711000000-1600000000' });
    expect(classifyJid('status@broadcast')).toMatchObject({ kind: 'status', chatKey: 'status-updates' });
    expect(classifyJid('120363000000000001@newsletter')).toMatchObject({ kind: 'channel' });
    expect(classifyJid('1700000000@broadcast')).toMatchObject({ kind: 'broadcast' });
});

test('default policy: only direct chats until the hub sends a policy', () => {
    expect(isAllowed(DEFAULT_POLICY, 'direct', '8801711000000@c.us')).toBe(true);
    for (const kind of ['group', 'status', 'channel', 'broadcast']) expect(isAllowed(DEFAULT_POLICY, kind, G)).toBe(false);
    expect(isAllowed(undefined, 'group', G)).toBe(false);
});

test('groups: off / selected / all; media only where the group switch is on', () => {
    const selected = { ...DEFAULT_POLICY, groups: 'selected', allowedGroups: { [G]: { downloadMedia: false } } };
    expect(isAllowed(selected, 'group', G)).toBe(true);
    expect(isAllowed(selected, 'group', '120363999999999999@g.us')).toBe(false);
    expect(shouldDownloadMedia(selected, 'group', G)).toBe(false);
    expect(shouldDownloadMedia({ ...selected, allowedGroups: { [G]: { downloadMedia: true } } }, 'group', G)).toBe(true);
    expect(isAllowed({ ...selected, groups: 'off' }, 'group', G)).toBe(false);
    expect(isAllowed({ ...DEFAULT_POLICY, groups: 'all' }, 'group', '120363999999999999@g.us')).toBe(true);
    expect(shouldDownloadMedia(DEFAULT_POLICY, 'direct', 'x@c.us')).toBe(true);
    expect(shouldDownloadMedia({ ...DEFAULT_POLICY, status: true }, 'status', 'status@broadcast')).toBe(false);
});

test('group keys are recognised (never stored as a customer number)', () => {
    expect(looksLikeGroupKey('120363426868963398')).toBe(true);
    expect(looksLikeGroupKey('8801711000000-1600000000')).toBe(true);
    expect(looksLikeGroupKey('8801711000000')).toBe(false);
});
