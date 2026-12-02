/* WA-Auto service worker: Web Push notifications for staff (message-section Phase 4).
 * No offline caching on purpose: the dashboard is always loaded fresh from the server. */
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
    let data = {};
    try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'WA-Auto', body: event.data ? event.data.text() : '' }; }
    event.waitUntil((async () => {
        // A focused, visible dashboard already shows new messages itself
        const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const watching = wins.some((c) => c.visibilityState === 'visible' && c.focused);
        if (watching && data.type === 'message') return;
        await self.registration.showNotification(data.title || 'WA-Auto', {
            body: data.body || '',
            tag: data.tag || undefined,
            renotify: !!data.tag,
            icon: '/icon.svg',
            badge: '/icon.svg',
            data: { chatKey: data.chatKey || null },
        });
    })());
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const chatKey = event.notification.data && event.notification.data.chatKey;
    const url = chatKey ? `/?chat=${encodeURIComponent(chatKey)}` : '/';
    event.waitUntil((async () => {
        const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const c of wins) {
            if ('focus' in c) {
                if (chatKey) c.postMessage({ type: 'open-chat', chatKey });
                return c.focus();
            }
        }
        return self.clients.openWindow(url);
    })());
});
