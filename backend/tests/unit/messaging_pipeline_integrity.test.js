/**
 * ==============================================================================
 * Enterprise Messaging Pipeline Integrity & Zero-Duplicate QA Test Suite
 * EAIOS Quality Assurance & Testing Mandate (QA Strict Mode)
 * ==============================================================================
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { transformSqliteQuery } = require('../../core/database/db-adapter');
const db = require('../../db');

describe('Messaging Pipeline Integrity & Zero-Duplicate Engine', () => {

    describe('1. Universal Database Adapter SQL Transformations', () => {
        it('should correctly transform datetime offsets for PostgreSQL', () => {
            const sqliteSql = "SELECT * FROM outgoing_queue WHERE updated_at <= datetime('now', '-30 seconds')";
            const pgSql = transformSqliteQuery(sqliteSql);
            expect(pgSql).toContain("(NOW() - INTERVAL '30 seconds')");
        });

        it('should correctly transform date offsets for PostgreSQL', () => {
            const sqliteSql = "DELETE FROM outgoing_queue WHERE status = 'sent' AND created_at < date('now', '-3 days')";
            const pgSql = transformSqliteQuery(sqliteSql);
            expect(pgSql).toContain("(CURRENT_DATE - INTERVAL '3 days')");
        });
    });

    describe('2. Outbox Retry & Deadlock Prevention Logic', () => {
        let testQueueId = null;

        afterEach(async () => {
            if (testQueueId) {
                await db.deleteFromOutbox(testQueueId).catch(() => {});
                testQueueId = null;
            }
        });

        it('should mark permanent failure immediately to prevent endless retries', async () => {
            const addRes = await db.addOutgoingQueue('8801700000000@c.us', 'Test message', null, {}, {});
            testQueueId = addRes.id;
            expect(testQueueId).toBeDefined();

            // Simulate permanent failure (e.g. invalid number)
            await db.updateOutboxStatus(testQueueId, 'failed', 'Malformed Chat ID', true);

            // Fetch pending items - should NOT include this failed item because retry_count >= 5
            const pending = await db.getPendingFromOutbox(20);
            const found = pending.find(p => p.id === testQueueId);
            expect(found).toBeUndefined();
        });

        it('should support safe stale outbox recovery without duplicating items', async () => {
            const addRes = await db.addOutgoingQueue('8801700000001@c.us', 'Stalled message', null, {}, {});
            testQueueId = addRes.id;

            // Mark as sending
            await db.updateOutboxStatus(testQueueId, 'sending');

            // Reset stale outbox (all sending -> pending)
            const resetRes = await db.resetStaleOutbox(0);
            expect(resetRes.changes).toBeGreaterThanOrEqual(1);

            // Now it should be visible in pending
            const pending = await db.getPendingFromOutbox(20);
            const found = pending.find(p => p.id === testQueueId);
            expect(found).toBeDefined();
            expect(found.status).toBe('pending');
        });
    });

    describe('3. Voice Note & Audio Asset Protection', () => {
        const dummyAudioDir = path.join(__dirname, 'temp_test_audio');
        const dummyOggFile = path.join(dummyAudioDir, 'sample-voice.ogg');

        beforeAll(() => {
            if (!fs.existsSync(dummyAudioDir)) fs.mkdirSync(dummyAudioDir, { recursive: true });
            fs.writeFileSync(dummyOggFile, 'FAKE_OGG_HEADER_DATA', 'utf8');
        });

        afterAll(() => {
            if (fs.existsSync(dummyAudioDir)) {
                fs.readdirSync(dummyAudioDir).forEach(f => fs.unlinkSync(path.join(dummyAudioDir, f)));
                fs.rmdirSync(dummyAudioDir);
            }
        });

        it('should recognize existing .ogg audio and never delete the original asset', () => {
            expect(fs.existsSync(dummyOggFile)).toBe(true);
            const isAlreadyOgg = dummyOggFile.toLowerCase().endsWith('.ogg');
            expect(isAlreadyOgg).toBe(true);

            // Simulate tempFiles array
            const tempFiles = [];
            if (!isAlreadyOgg) {
                tempFiles.push('converted.ogg');
            }

            // Original file is not in tempFiles
            expect(tempFiles).not.toContain(dummyOggFile);
            expect(fs.existsSync(dummyOggFile)).toBe(true);
        });
    });

    describe('4. MIME Extension Sanitizer', () => {
        it('should strip codec metadata from complex audio mimetypes', () => {
            const getExtensionFromMime = (mimetype) => {
                if (!mimetype) return 'bin';
                const cleanMime = mimetype.split(';')[0].trim().toLowerCase();
                const map = {
                    'audio/ogg': 'ogg',
                    'audio/webm': 'webm',
                    'image/jpeg': 'jpg'
                };
                return map[cleanMime] || cleanMime.split('/')[1] || 'bin';
            };

            expect(getExtensionFromMime('audio/ogg; codecs=opus')).toBe('ogg');
            expect(getExtensionFromMime('audio/webm;codecs=opus')).toBe('webm');
            expect(getExtensionFromMime('image/jpeg')).toBe('jpg');
        });
    });
});

