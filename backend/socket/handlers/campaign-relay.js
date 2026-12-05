'use strict';
/**
 * Socket.io hub handlers: Campaign and process relays: campaign content / delays, process events, scheduler ACKs, scheduled campaign updates.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */

module.exports = function register(socket, ctx) {
    const { campaignService, io, schedulerBus, updateCampaignDelay } = ctx;

    // Live message edit from the progress dialog. Scheduled runs send both `id` and `campaignId`, so the
    // engine is chosen by `source` (it used to go to the instant engine and was silently dropped).
    // Answers through the ack: { ok } or { ok: false, error }. Other dashboards hear only applied edits.
    socket.on('update_campaign_content', async (data = {}, ack) => {
        const reply = typeof ack === 'function' ? ack : () => { };
        const { id, campaignId, text, source } = data || {};
        const { MAX_MESSAGE_CHARS, saveLiveMessage } = require('../../core/repositories/campaign-schedule');
        if (typeof text !== 'string' || !text.trim()) return reply({ ok: false, error: 'Message cannot be empty' });
        if (text.length > MAX_MESSAGE_CHARS) return reply({ ok: false, error: `Message is longer than ${MAX_MESSAGE_CHARS} characters` });

        const scheduled = source === 'scheduled_campaign' || (!id && campaignId);
        try {
            if (scheduled) {
                const { updateScheduledContent } = require('../../scheduler');
                if (!updateScheduledContent(campaignId || id, text)) return reply({ ok: false, error: 'Campaign is not running' });
                await saveLiveMessage(campaignId || id, text).catch((e) => console.warn('[Hub] Live edit not saved:', e.message));
            } else if (id) {
                campaignService.updateActiveContent(id, text);
            } else {
                return reply({ ok: false, error: 'No campaign given' });
            }
        } catch (e) {
            return reply({ ok: false, error: e.message });
        }
        io.emit('campaign_content_updated', { id, campaignId, text });
        reply({ ok: true });
    });

    // Live speed from the progress dialog: `speed` is a factor on the campaign's own delays (0.5–2); old
    // clients may still send delays. Both are clamped to the anti-ban floor by the scheduler.
    socket.on('update_execution_delays', (data = {}, ack) => {
        const reply = typeof ack === 'function' ? ack : () => { };
        const { campaignId, delayMinMs, delayMaxMs, speed } = data || {};
        const { setCampaignSpeed } = require('../../scheduler');
        const result = speed !== undefined
            ? setCampaignSpeed(campaignId, speed)
            : updateCampaignDelay(campaignId, delayMinMs, delayMaxMs);
        if (result && result.ok) io.emit('execution_speed_changed', { campaignId, ...result });
        reply(result || { ok: false, error: 'Not applied' });
    });

    /* Carousel events removed */

    // --- Process Relay ---
    socket.on('process_start', (data) => io.emit('process_start', data));

    socket.on('process_update', (data) => io.emit('process_update', data));

    socket.on('process_end', (data) => io.emit('process_end', data));

    // --- Scheduler Message ACK relay ---
    // whatsapp-service emits scheduler_msg_sent/error, we forward to schedulerBus
    socket.on('scheduler_msg_sent', (data) => {
        schedulerBus.emit('scheduler_msg_sent', data);
    });

    socket.on('scheduler_msg_error', (data) => {
        schedulerBus.emit('scheduler_msg_error', data);
    });

    // --- Scheduled Campaign Relay ---
    // Relay real-time status updates to all frontend clients
    socket.on('scheduled_campaign_update', (data) => io.emit('scheduled_campaign_update', data));
};
