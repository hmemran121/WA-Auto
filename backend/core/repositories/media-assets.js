'use strict';
/**
 * Media assets (Single Instance Storage: one stored file per content hash). Ported from db.js in B-4.3
 * with the same names and result shapes; db.js re-exports these.
 */
const { one, many, changes, query } = require('./base');

/** The asset with this content hash, or undefined (as db.get returned). */
const getAssetByHash = async (hash, ctx) => (await one('SELECT * FROM media_assets WHERE hash = $1', [hash], ctx)) || undefined;

/** Inserts the asset, or replaces url / type / filename / protection of the same hash. */
const saveAsset = async (asset, ctx) => {
    const { hash, url, type, filename, is_protected = 0 } = asset;
    await query(
        `INSERT INTO media_assets (hash, url, type, filename, is_protected, created_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         ON CONFLICT (hash) DO UPDATE SET url = EXCLUDED.url, type = EXCLUDED.type, filename = EXCLUDED.filename,
             is_protected = EXCLUDED.is_protected`,
        [hash, url, type, filename, is_protected],
        ctx,
    );
    return { success: true };
};

/** Protected assets survive the daily cleanup (used by templates). success = a row changed. */
const markAssetProtected = async (url, isProtected, ctx) => {
    const n = await changes('UPDATE media_assets SET is_protected = $1 WHERE url = $2', [isProtected ? 1 : 0, url], ctx);
    return { success: n > 0 };
};

/** Assets the daily cleanup may delete (not protected by a template). */
const getUnprotectedAssets = async (ctx) => many('SELECT * FROM media_assets WHERE is_protected = 0', [], ctx);

/** Removes the asset row (the daily cleanup deletes the file first, or finds it already gone). */
const deleteAssetByHash = async (hash, ctx) => changes('DELETE FROM media_assets WHERE hash = $1', [hash], ctx);

module.exports = { getAssetByHash, saveAsset, markAssetProtected, getUnprotectedAssets, deleteAssetByHash };
