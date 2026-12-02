'use strict';
// Follow-up reminders: due chats come back to the inbox and staff get a reminder (every 30 s).
// Moved out of routes/chat-inbox.js unchanged (Phase B-5.2). The route keeps app.runChatReminderTick for tests.

const createChatReminderTick = ({ chatWorkspace, conversations, emitToChat, io, webPush }) => async () => {
    if (!(await conversations.hasWorkspaceColumns())) return [];
    const due = await chatWorkspace.takeDueReminders();
    due.forEach((r) => {
        emitToChat(io, 'conversation_updated', { chat_key: r.chat_key, snoozed_until: null, snooze_note: null });
        emitToChat(io, 'chat_reminder_due', { chat_key: r.chat_key, name: r.name, note: r.note, user_id: r.user_id });
        webPush.notify(r.user_id ? [r.user_id] : null, {
            type: 'reminder', chatKey: r.chat_key, tag: `reminder-${r.chat_key}`,
            title: `⏰ রিমাইন্ডার: ${r.name}`, body: r.note || 'এই চ্যাটে ফিরে যাওয়ার সময় হয়েছে',
        }).catch(() => {});
    });
    return due;
};

const start = (ctx) => {
    const runChatReminderTick = createChatReminderTick(ctx);
    setInterval(() => { runChatReminderTick().catch((e) => console.error('[Reminders]', e.message)); }, 30 * 1000);
};

module.exports = { start, createChatReminderTick };
