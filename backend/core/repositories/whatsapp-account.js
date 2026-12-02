'use strict';
/**
 * The connected WhatsApp account (single session: the most recently active row). Ported from db.js in
 * B-4.3 with the same names and result shapes; db.js re-exports these.
 */
const { one, query } = require('./base');

/** Inserts the account or refreshes the row of the same wid. Resolves { id } (the old lastID). */
const updateConnectedAccount = async (data, ctx) => {
    const { wid, number, name, platform } = data;
    const row = await one(
        `INSERT INTO whatsapp_accounts (wid, number, name, platform, last_active)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
         ON CONFLICT (wid) DO UPDATE SET
             number = EXCLUDED.number,
             name = EXCLUDED.name,
             platform = EXCLUDED.platform,
             last_active = CURRENT_TIMESTAMP
         RETURNING id`,
        [wid, number, name, platform],
        ctx,
    );
    return { id: row ? row.id : null };
};

/** The most recently active account, or null. */
const getConnectedAccount = async (ctx) => one('SELECT * FROM whatsapp_accounts ORDER BY last_active DESC LIMIT 1', [], ctx);

/** Forgets every account (logout / "clear session"). */
const clearConnectedAccount = async (ctx) => {
    await query('DELETE FROM whatsapp_accounts', [], ctx);
    return { success: true };
};

module.exports = { updateConnectedAccount, getConnectedAccount, clearConnectedAccount };
