/**
 * store-compat.js — `window.Store` for our own page code on whatsapp-web.js >= 1.34.8.
 *
 * whatsapp-web.js 1.34.8 stopped exposing `window.Store` (it calls WhatsApp Web's modules through
 * `window.require(...)` directly). The worker's own page code (inbox index, history, sources, LID
 * lookups, message revoke) still reads `window.Store.Chat`, `.Msg`, `.WidFactory`, `.LidUtils`, …
 *
 * `exposeStoreCompat` is passed to the client as `evalOnNewDoc`, so it runs in every new WhatsApp
 * Web document BEFORE the app boots. It defines `window.Store` as a lazy getter:
 *  - while WhatsApp Web's modules are not loaded it returns `undefined` (exactly like the old
 *    library before injection, so `typeof window.Store !== 'undefined'` still means "app ready");
 *  - once they are, it builds the object from the same modules the old Store.js used and caches it
 *    when every key we rely on is present.
 *
 * The function is serialised into the page: it must not reference anything outside its own body.
 */
'use strict';
/* istanbul ignore file -- page code: serialised into WhatsApp Web, coverage counters cannot follow it */

function exposeStoreCompat() {
    if (Object.getOwnPropertyDescriptor(window, 'Store')) return; // already defined in this document
    var cache = null;
    var REQUIRED = ['Chat', 'Msg', 'WidFactory', 'LidUtils', 'Cmd'];

    var load = function (name) {
        try { return window.require(name); } catch (e) { return undefined; }
    };

    var build = function () {
        if (typeof window.require !== 'function') return undefined;
        var collections = load('WAWebCollections');
        if (!collections || !collections.Chat || !collections.Msg) return undefined;
        var store = Object.assign({}, collections);
        var cmd = load('WAWebCmd');
        var conn = load('WAWebConnModel');
        store.WidFactory = load('WAWebWidFactory');
        store.LidUtils = load('WAWebApiContact');
        store.HistorySync = load('WAWebSendNonMessageDataRequest');
        store.ConversationMsgs = load('WAWebChatLoadMessages');
        store.FindOrCreateChat = load('WAWebFindChatAction');
        store.Cmd = cmd ? cmd.Cmd : undefined;
        store.MsgActionChecks = load('WAWebMsgActionCapability');
        store.Conn = conn ? conn.Conn : undefined;
        store.User = load('WAWebUserPrefsMeUser');
        // Chat.find() as the old Store provided it (some WhatsApp Web builds lack findImpl)
        if (store.Chat && (!store.Chat._find || !store.Chat.findImpl)) {
            store.Chat._find = function (wid) {
                var target = store.Chat.get(wid);
                return Promise.resolve(target || { id: wid });
            };
            store.Chat.findImpl = store.Chat._find;
        }
        store.__compat = true;
        return store;
    };

    Object.defineProperty(window, 'Store', {
        configurable: true,
        enumerable: false,
        get: function () {
            if (cache) return cache;
            var store = build();
            if (store && REQUIRED.every(function (k) { return !!store[k]; })) cache = store;
            return store;
        },
        set: function (value) { cache = value || null; },
    });
}

module.exports = { exposeStoreCompat };
