'use strict';
/**
 * Daily Single Instance Storage cleanup (03:00, started by core/process/start-server.js). Unprotected
 * assets older than 30 days are deleted from uploads/ and from media_assets; rows whose file is already
 * gone are dropped. Moved out of the startup block in B-4.3 (unchanged logic, now testable).
 */
const fs = require('fs');
const { resolveUploadPath } = require('../../utils/uploads');
const mediaAssets = require('../repositories/media-assets');

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** deps (tests): { fs, resolveUploadPath, repo, now }. Resolves { deletedFiles, droppedRows }. */
const cleanupUnprotectedMedia = async (deps = {}) => {
    const fsx = deps.fs || fs;
    const resolve = deps.resolveUploadPath || resolveUploadPath;
    const repo = deps.repo || mediaAssets;
    const now = deps.now || Date.now();
    const out = { deletedFiles: 0, droppedRows: 0 };

    for (const asset of await repo.getUnprotectedAssets()) {
        // Only ever delete inside uploads/ (the URL comes from the DB)
        const filePath = resolve(asset.url);
        if (filePath && fsx.existsSync(filePath)) {
            const stats = fsx.statSync(filePath);
            if (now - stats.mtimeMs > MAX_AGE_MS) {
                console.log(`[SIS] Deleting old unprotected asset: ${asset.url}`);
                fsx.unlinkSync(filePath);
                await repo.deleteAssetByHash(asset.hash);
                out.deletedFiles++;
            }
        } else {
            await repo.deleteAssetByHash(asset.hash);
            out.droppedRows++;
        }
    }
    return out;
};

module.exports = { cleanupUnprotectedMedia, MAX_AGE_MS };
