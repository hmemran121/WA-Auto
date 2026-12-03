'use strict';
/**
 * Contact groups (broadcast lists) and their members. Ported from db.js in B-4.3 with the same names and
 * result shapes (db.js re-exports these; tests/integration/repo_groups.test.js pins them).
 * GROUP_CONCAT is the custom aggregate created by the baseline migration (comma separated); the
 * unquoted aliases come back lower-case (groupnames, groupids), as before.
 */
const { one, many, changes, query, withTransaction } = require('./base');

const getGroups = async (ctx) => many('SELECT * FROM groups', [], ctx);

const addGroup = async (name, description = '', ctx) => {
    const row = await one('INSERT INTO groups (name, description) VALUES ($1, $2) RETURNING id', [name, description], ctx);
    return { id: row ? row.id : null, name };
};

/** Memberships go with the group (ON DELETE CASCADE); contacts stay. */
const deleteGroup = async (id, ctx) => {
    await query('DELETE FROM groups WHERE id = $1', [id], ctx);
    return { success: true };
};

/**
 * Members of a group, each with all of its groups (groupnames / groupids, comma separated).
 * A rule-based group (groups.rules) gets its members from the rules (core/repositories/segments.js).
 */
const getContactsByGroup = async (groupId, ctx) => {
    const segments = require('./segments');
    const rules = await segments.rulesOf(groupId, ctx);
    if (rules) return segments.members(rules, {}, ctx);
    return savedMembers(groupId, ctx);
};

const savedMembers = async (groupId, ctx) => many(
    `SELECT c.*, GROUP_CONCAT(g2.name) AS groupNames, GROUP_CONCAT(g2.id) AS groupIds
     FROM customers c
     JOIN contact_groups cg ON c.id = cg.contact_id
     LEFT JOIN contact_groups cg2 ON c.id = cg2.contact_id
     LEFT JOIN groups g2 ON cg2.group_id = g2.id
     WHERE cg.group_id = $1
     GROUP BY c.id`,
    [groupId],
    ctx,
);

/** Idempotent; an unknown contact or group rejects (foreign key). */
const addContactToGroup = async (contactId, groupId, ctx) => {
    await query('INSERT INTO contact_groups (contact_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [contactId, groupId], ctx);
    return { success: true };
};

/**
 * Replaces the membership with contactIds in one transaction. Duplicate and unknown ids are skipped
 * (before B-4.3 they failed one by one in the background while the rest were inserted). The promise
 * now resolves after the write; the adapter version resolved before its statements had run, and its
 * DELETE could even run after some of the INSERTs on another connection.
 */
const syncGroupContacts = async (groupId, contactIds, ctx) => withTransaction(async (tx) => {
    await query('DELETE FROM contact_groups WHERE group_id = $1', [groupId], tx);
    const ids = (contactIds || []).map(Number).filter(Number.isInteger);
    if (ids.length > 0) {
        await query(
            `INSERT INTO contact_groups (contact_id, group_id)
             SELECT c.id, $2 FROM customers c WHERE c.id = ANY($1::int[])
             ON CONFLICT DO NOTHING`,
            [ids, groupId],
            tx,
        );
    }
    return { success: true };
}, ctx);

/** Leaves one group only (the contact is not deleted). */
const removeContactFromGroup = async (contactId, groupId, ctx) => ({
    success: true,
    changes: await changes('DELETE FROM contact_groups WHERE contact_id = $1 AND group_id = $2', [contactId, groupId], ctx),
});

module.exports = { getGroups, addGroup, deleteGroup, getContactsByGroup, addContactToGroup, syncGroupContacts, removeContactFromGroup };
