/**
 * Opt-out detection (2026-12-03): only a short message that, as a whole, asks to stop counts.
 */
'use strict';

const { isOptOutMessage } = require('../../core/messaging/opt-out');

describe('isOptOutMessage', () => {
    test.each([
        'STOP', 'stop', 'Stop!', ' stop please ', 'Unsubscribe', 'opt out', 'stop sending messages',
        "don't send me messages", 'dont message me again', 'do not text me',
        'মেসেজ দিবেন না', 'আর মেসেজ দিবেন না', 'আমাকে আর মেসেজ পাঠাবেন না।', 'ম্যাসেজ দিয়েন না', 'এসএমএস দিবেন না',
        'আর কোনো মেসেজ দিবেন না প্লিজ', 'বন্ধ করুন', 'মেসেজ বন্ধ করেন', 'স্টপ',
        'msg diben na', 'ar msg diben na', 'R message diyen na', 'sms dien na plz', 'msg bondho koren',
        'STOP 🙏',
    ])('opt-out: %s', (text) => expect(isOptOutMessage(text)).toBe(true));

    test.each([
        'না', 'no', 'না, ২ কেজি লাগবে', 'stop by tomorrow at the shop', 'দাম কত?',
        'অর্ডার বন্ধ করুন', 'don\'t send the fish today', 'msg diben na? ami order dite chai, please price ta janan',
        '', null, undefined, 'stop '.repeat(40),
    ])('not opt-out: %s', (text) => expect(isOptOutMessage(text)).toBe(false));
});
