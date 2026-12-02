'use strict';
// Inbox delta sync: asks the worker for chats changed since the last sync, every 10 minutes.
// Moved out of server.js unchanged (Phase B-5.2). Started by workers/index.js (never under NODE_ENV=test).
const { state: hub } = require('../socket/hub-state');

const INBOX_DELTA_MS = 10 * 60 * 1000;

const start = ({ requestInboxSync }) => {
    setInterval(() => {
        if (hub.waStatus.state !== 'ready' || Date.now() - hub.inboxRequestAt < 15000) return;
        requestInboxSync(true);
    }, INBOX_DELTA_MS).unref();
};

module.exports = { start, INBOX_DELTA_MS };
