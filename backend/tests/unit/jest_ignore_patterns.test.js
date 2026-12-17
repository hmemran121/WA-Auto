// The suites jest.config.js skips must stay skipped whatever folder the repo is in. On Windows Jest
// turns an ignore pattern into a regex, so a root path with a dot folder (a git worktree under
// `.claude\worktrees\`) broke the old `<rootDir>/tests/...` entries and both suites ran (2026-12-17).
const fs = require('fs');
const path = require('path');
const { replacePathSepForRegex } = require('jest-regex-util');

const BACKEND = path.join(__dirname, '../..');
const LIVE_SCRIPT = 'tests/integration/unified_tracker.test.js';
const REAL_DATA = 'tests/flows/real_data_campaign.test.js';

const ROOTS = path.sep === '\\'
    ? ['G:\\Repo\\WA-Auto\\backend', 'G:\\Repo\\WA-Auto\\.claude\\worktrees\\some-name-c89ecf\\backend']
    : ['/repo/WA-Auto/backend', '/repo/WA-Auto/.claude/worktrees/some-name-c89ecf/backend'];

const loadConfig = (runQuarantined) => {
    const before = process.env.RUN_QUARANTINED;
    if (runQuarantined) process.env.RUN_QUARANTINED = '1';
    else delete process.env.RUN_QUARANTINED;
    try {
        let config;
        jest.isolateModules(() => { config = require('../../jest.config.js'); });
        return config;
    } finally {
        if (before === undefined) delete process.env.RUN_QUARANTINED;
        else process.env.RUN_QUARANTINED = before;
    }
};

// Same steps as jest-config's normalize(): put the root path in, then convert separators for a regex.
const isIgnored = (config, root, file) => config.testPathIgnorePatterns
    .map((p) => new RegExp(replacePathSepForRegex(p.replace(/<rootDir>/g, root))))
    .some((re) => re.test(path.join(root, file)));

describe.each(ROOTS)('repo in %s', (root) => {
    test('the live-server script and the quarantined suite are skipped', () => {
        const config = loadConfig(false);
        expect(isIgnored(config, root, LIVE_SCRIPT)).toBe(true);
        expect(isIgnored(config, root, REAL_DATA)).toBe(true);
    });

    test('RUN_QUARANTINED=1 runs the quarantined suite, never the live-server script', () => {
        const config = loadConfig(true);
        expect(isIgnored(config, root, REAL_DATA)).toBe(false);
        expect(isIgnored(config, root, LIVE_SCRIPT)).toBe(true);
    });

    test('ordinary suites still run', () => {
        const config = loadConfig(false);
        expect(isIgnored(config, root, 'tests/integration/enterprise_api.test.js')).toBe(false);
        expect(isIgnored(config, root, 'tests/unit/jest_ignore_patterns.test.js')).toBe(false);
    });
});

test('the skipped files exist under these names (a rename must update jest.config.js)', () => {
    expect(fs.existsSync(path.join(BACKEND, LIVE_SCRIPT))).toBe(true);
    expect(fs.existsSync(path.join(BACKEND, REAL_DATA))).toBe(true);
});

test('second layer: loading the live-server script under Jest sends no request', () => {
    const realFetch = global.fetch;
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    global.fetch = jest.fn(() => Promise.reject(new Error('blocked by the test')));
    try {
        jest.isolateModules(() => { require('../integration/unified_tracker.test.js'); });
        expect(global.fetch).not.toHaveBeenCalled();
    } finally {
        global.fetch = realFetch;
        log.mockRestore();
        error.mockRestore();
    }
});
