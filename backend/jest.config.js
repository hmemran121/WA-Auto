/**
 * Jest configuration.
 *
 * Safety rails: every test runs against the isolated *_test database (tests/setup/*), and
 * core/database/test-db-guard.js makes db-pg.js refuse any other database under Jest.
 *
 * Quarantine: suites listed below are known to fail because of real application bugs (or need
 * data the test DB does not have). They are skipped by default so `npm test` is a trustworthy
 * green baseline, and they run with `npm run test:quarantine`. Each entry names the finding that
 * must be fixed before it is removed from the list. See tests/QUARANTINE.md.
 *
 * These patterns are regexes and must not contain <rootDir>: on Windows a root path with a dot folder
 * (a worktree under .claude\worktrees) turns into a regex that matches nothing, and the suites run.
 * tests/unit/jest_ignore_patterns.test.js guards this.
 */

// Never run under Jest: these are manual scripts that talk to a LIVE server / WhatsApp session.
const NEVER_RUN = [
    // POSTs /api/campaigns/run-instant to http://localhost:3001 on import (would send real messages)
    '[/\\\\]tests[/\\\\]integration[/\\\\]unified_tracker\\.test\\.js$',
];

const QUARANTINED = [
    // (OMS suites left quarantine in Phase A slice 1: C-9 + merge fix. Remaining debt-chain
    //  divergences are marked test.failing inside the files, see tests/QUARANTINE.md.)
    // Needs a *_test clone of real data (hardcoded group/template ids), see QA_STRICT_MODE §3.2
    '[/\\\\]tests[/\\\\]flows[/\\\\]real_data_campaign\\.test\\.js$',
];

const runQuarantined = process.env.RUN_QUARANTINED === '1';

module.exports = {
    testEnvironment: 'node',
    setupFiles: ['<rootDir>/tests/setup/test-env.js'],
    globalSetup: '<rootDir>/tests/setup/global-setup.js',
    testPathIgnorePatterns: ['/node_modules/', ...NEVER_RUN, ...(runQuarantined ? [] : QUARANTINED)],
    // Real gate (Phase B-6, measured 2026-12-02; overall lines 86.3, statements 82.5, functions 87.0,
    // branches 69.1). Set just below today's level so coverage can only go up; the money and messaging
    // domains have stricter floors. `npm run test:coverage` fails when a number drops below these.
    coverageThreshold: {
        // "global" = every file NOT matched by a folder below (admin, plugins, notify, fish module,
        // utils: measured lines 72.2, statements 71.2, functions 72.0, branches 58.0)
        global: {
            branches: 57,
            functions: 71,
            lines: 71,
            statements: 70,
        },
        './core/orders/': { lines: 93, functions: 93, branches: 72 },
        './core/ledger/': { lines: 93, functions: 85, branches: 63 },
        './core/payments/': { lines: 92, functions: 95, branches: 80 },
        './core/messaging/': { lines: 92, functions: 92, branches: 70 },
        './core/auth/': { lines: 86, functions: 95, branches: 67 },
        // B-4 repositories replace db.js: every port arrives with its tests (100% at 4.2)
        './core/repositories/': { lines: 95, functions: 95, branches: 85 },
    },
    collectCoverageFrom: [
        'core/**/*.js',
        'modules/**/*.js',
        'utils/**/*.js',
        '!**/node_modules/**',
        '!**/tests/**',
        '!**/jest.config.js',
        '!**/server.js',
        // server.js's listen/startup block, moved out in B-5.4: binds the real port, never runs in tests
        '!core/process/start-server.js',
    ],
    testTimeout: 30000,
    verbose: true,
};
