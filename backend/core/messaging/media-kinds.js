'use strict';
/**
 * Which incoming media the AI can understand (Gemini reads images and audio directly).
 * Stickers arrive as image/webp and videos / documents are not understood.
 */
const DESCRIBABLE_IMAGES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/heic', 'image/heif']);

/** 'audio' | 'image' | null for a stored media type such as 'audio/ogg; codecs=opus'. */
const mediaKind = (type) => {
    const t = String(type || '').split(';')[0].trim().toLowerCase();
    if (t.startsWith('audio/')) return 'audio';
    if (DESCRIBABLE_IMAGES.has(t)) return 'image';
    return null;
};

module.exports = { DESCRIBABLE_IMAGES, mediaKind };
