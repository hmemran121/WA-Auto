/**
 * media-limits.js — how big a media file may be on its way from the WhatsApp worker to the hub (pure).
 *
 * The worker sends media to the hub as base64 inside socket messages (an incoming photo / video, a re-downloaded
 * file) and downloads files up to MAX_MEDIA_BYTES (its own constant of the same name in whatsapp-service.js; a
 * test keeps the two equal). F9 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): the hub's socket.io server kept the
 * 1 MB default maxHttpBufferSize, so anything bigger closed the worker's connection: the message was lost, a
 * re-download timed out, and each reconnect ran a full inbox sync. The hub now accepts the largest file the
 * worker sends, as base64, plus room for the rest of the message.
 */
'use strict';

const MB = 1024 * 1024;
const MAX_MEDIA_BYTES = 25 * MB;

/** Length of the base64 text for a file of `bytes` bytes. */
const base64Length = (bytes) => 4 * Math.ceil(bytes / 3);

/** socket.io maxHttpBufferSize for the hub: the largest media file as base64 + 2 MB for the other fields. */
const SOCKET_MAX_BUFFER_BYTES = base64Length(MAX_MEDIA_BYTES) + 2 * MB;

module.exports = { MAX_MEDIA_BYTES, SOCKET_MAX_BUFFER_BYTES, base64Length };
