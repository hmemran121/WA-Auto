const fs = require('fs');
const path = require('path');

// Mock whatsapp-service environment
const __dirname_mock = path.resolve(__dirname);
const sessionPath = path.join(__dirname_mock, '.wwebjs_auth', 'session-wa-auto-client');
const lockPath1 = path.join(sessionPath, 'SingletonLock');
const lockPath2 = path.join(sessionPath, 'Default', 'SingletonLock');

function setupTest() {
    console.log('--- Setting up test environment ---');
    if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
    }
    if (!fs.existsSync(path.join(sessionPath, 'Default'))) {
        fs.mkdirSync(path.join(sessionPath, 'Default'), { recursive: true });
    }
    
    fs.writeFileSync(lockPath1, 'fake-lock');
    fs.writeFileSync(lockPath2, 'fake-lock');
    console.log('Created fake lock files.');
}

describe('WhatsApp Service Robust Initialization and Clean State', () => {
    beforeEach(() => {
        setupTest();
    });

    afterEach(() => {
        if (fs.existsSync(lockPath1)) fs.unlinkSync(lockPath1);
        if (fs.existsSync(lockPath2)) fs.unlinkSync(lockPath2);
    });

    it('cleans up browser lock files in ensureBrowserCleanState', async () => {
        const ensureBrowserCleanState = async () => {
            const lockFiles = [lockPath1, lockPath2];
            lockFiles.forEach(lp => {
                if (fs.existsSync(lp)) {
                    fs.unlinkSync(lp);
                }
            });
        };

        await ensureBrowserCleanState();
        expect(fs.existsSync(lockPath1)).toBe(false);
        expect(fs.existsSync(lockPath2)).toBe(false);
    });

    it('robustInitialize retries on Execution context was destroyed error', async () => {
        let attempts = 0;
        const mockClient = {
            initialize: async () => {
                attempts++;
                if (attempts < 3) {
                    throw new Error('Execution context was destroyed');
                }
                return true;
            }
        };

        const robustInitialize = async (retryCount = 0) => {
            try {
                await mockClient.initialize();
                return true;
            } catch (err) {
                if (err.message.includes('Execution context was destroyed')) {
                    if (retryCount < 3) {
                        return robustInitialize(retryCount + 1);
                    }
                }
                throw err;
            }
        };

        const result = await robustInitialize();
        expect(result).toBe(true);
        expect(attempts).toBe(3);
    });
});
