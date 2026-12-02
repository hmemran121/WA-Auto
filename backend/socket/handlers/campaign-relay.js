'use strict';
/**
 * Socket.io hub handlers: Campaign and process relays: campaign content / delays, process events, scheduler ACKs, scheduled campaign updates.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */

module.exports = function register(socket, ctx) {
    const { campaignService, io, schedulerBus, updateCampaignDelay } = ctx;

    socket.on('update_campaign_content', async (data) => {
        const { id, campaignId, text } = data;
        console.log(`[Hub] Live Update Request: id=${id}, campaignId=${campaignId}, textLength=${text?.length}`);

        if (id) {
            // Instant Campaign
            campaignService.updateActiveContent(id, text);
        } else if (campaignId) {
            // Scheduled Campaign
            const { updateScheduledContent } = require('../../scheduler');
            updateScheduledContent(campaignId, text);
        }

        io.emit('campaign_content_updated', { id, campaignId, text });
    });

    socket.on('update_execution_delays', (data) => {
        const { campaignId, delayMinMs, delayMaxMs } = data;
        // I-4: this used to call an undefined `scheduler` variable and threw on every event
        updateCampaignDelay(campaignId, delayMinMs, delayMaxMs);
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
