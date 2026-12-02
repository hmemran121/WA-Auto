/**
 * store-compat: the lazy `window.Store` our page code needs on whatsapp-web.js >= 1.34.8.
 * The function runs in a fresh VM context that plays the browser `window`.
 */
'use strict';

const vm = require('vm');
const { exposeStoreCompat } = require('../../core/whatsapp/store-compat');

const makeWindow = () => {
    const ctx = { Promise };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(`(${exposeStoreCompat.toString()})()`, ctx);
    return ctx;
};

const fakeModules = () => {
    const chat = { get: (id) => (id === 'known@c.us' ? { id } : undefined) };
    return {
        WAWebCollections: { Chat: chat, Msg: { getModelsArray: () => [] }, Contact: {} },
        WAWebWidFactory: { createWid: (s) => s },
        WAWebApiContact: { getPhoneNumber: () => 'pn' },
        WAWebCmd: { Cmd: { sendRevokeMsgs: () => true } },
        WAWebConnModel: { Conn: { serialize: () => ({}) } },
        WAWebChatLoadMessages: { loadEarlierMsgs: () => [] },
    };
};

test('Store is undefined until WhatsApp Web modules exist (keeps the "app ready" check meaningful)', () => {
    const w = makeWindow();
    expect(typeof w.Store).toBe('undefined');
    w.require = () => { throw new Error('module not defined yet'); };
    expect(typeof w.Store).toBe('undefined');
});

test('Store is built from the same modules as the old library and cached once complete', () => {
    const w = makeWindow();
    const mods = fakeModules();
    let calls = 0;
    w.require = (name) => { calls += 1; if (!(name in mods)) throw new Error(`no ${name}`); return mods[name]; };

    const s = w.Store;
    expect(s.Chat).toBe(mods.WAWebCollections.Chat);
    expect(s.Msg).toBe(mods.WAWebCollections.Msg);
    expect(s.WidFactory).toBe(mods.WAWebWidFactory);
    expect(s.LidUtils).toBe(mods.WAWebApiContact);
    expect(s.Cmd).toBe(mods.WAWebCmd.Cmd);
    expect(s.Conn).toBe(mods.WAWebConnModel.Conn);
    expect(s.ConversationMsgs).toBe(mods.WAWebChatLoadMessages);
    expect(s.MsgActionChecks).toBeUndefined(); // missing module -> undefined, never a throw

    const before = calls;
    expect(w.Store).toBe(s); // cached: complete set of required keys
    expect(calls).toBe(before);
});

test('an incomplete Store is not cached (rebuilt when the rest of the app has loaded)', () => {
    const w = makeWindow();
    const mods = fakeModules();
    delete mods.WAWebCmd;
    w.require = (name) => { if (!(name in mods)) throw new Error(`no ${name}`); return mods[name]; };
    const first = w.Store;
    expect(first.Cmd).toBeUndefined();
    mods.WAWebCmd = { Cmd: { openChatBottom: () => true } };
    expect(w.Store.Cmd).toBe(mods.WAWebCmd.Cmd);
});

test('Chat.find falls back like the old Store (known chat or a stub with the id)', async () => {
    const w = makeWindow();
    const mods = fakeModules();
    w.require = (name) => mods[name];
    await expect(w.Store.Chat.findImpl('known@c.us')).resolves.toEqual({ id: 'known@c.us' });
    await expect(w.Store.Chat.findImpl('new@c.us')).resolves.toEqual({ id: 'new@c.us' });
});

test('running it twice in one document keeps the first definition', () => {
    const w = makeWindow();
    vm.runInContext(`(${exposeStoreCompat.toString()})()`, w);
    expect(typeof w.Store).toBe('undefined');
});
