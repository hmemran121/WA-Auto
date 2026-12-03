'use strict';
/**
 * The media a campaign sends: its own attachments (saved with the campaign since 2026-12-03), else its
 * template's media (templates.media_path holds a JSON list, or one path). Used by the scheduler, recovery
 * after a restart and Smart Resend, so all three send the same media.
 */
const { parseJson } = require('../../utils/json');

const tryJson = (v) => { try { return parseJson(v, null); } catch (e) { return null; } };

const campaignAttachments = (campaign) => {
    if (!campaign) return [];
    const own = Array.isArray(campaign.attachments) ? campaign.attachments : tryJson(campaign.attachments);
    if (Array.isArray(own) && own.length) return own.filter((a) => a && a.url);
    const mp = campaign.template_media_path;
    if (!mp) return [];
    const list = tryJson(mp);
    if (Array.isArray(list)) return list.filter((a) => a && a.url);
    return [{ url: mp, type: campaign.template_media_type || null }];
};

module.exports = { campaignAttachments };
