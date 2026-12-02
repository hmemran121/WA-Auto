'use strict';
/**
 * Socket.io hub (Phase B-5.4): on every connection, event policy and permission rooms first, then
 * the handlers of socket/handlers/. Every handler gets the same ctx from server.js.
 */
const status = require('./handlers/status');
const incoming = require('./handlers/incoming');
const outgoing = require('./handlers/outgoing');
const history = require('./handlers/history');
const campaignRelay = require('./handlers/campaign-relay');
const admin = require('./handlers/admin');

module.exports = function registerHub(io, ctx) {
    const { enforceEventPolicy, joinPermissionRooms, waSources } = ctx;

    io.on('connection', async (socket) => {
        // The WhatsApp worker filters groups/status/channels with the policy from Settings (pushed on connect)
        if (socket.isService) waSources.pushPolicy(socket);
        // Must run before any handler is registered: every event is checked against socket-policy.js
        enforceEventPolicy(socket);
        joinPermissionRooms(socket); // chat contents go only to users with chat.view
        console.log('Socket Client connected:', socket.id, socket.isService ? '(wa-service)' : `(${socket.user && socket.user.role})`);

        status(socket, ctx);
        incoming(socket, ctx);
        outgoing(socket, ctx);
        history(socket, ctx);
        campaignRelay(socket, ctx);
        admin(socket, ctx);
    });
};
