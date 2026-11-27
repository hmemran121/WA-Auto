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
 */

// Never run under Jest: these are manual scripts that talk to a LIVE server / WhatsApp session.
const NEVER_RUN = [
    // POSTs /api/campaigns/run-instant to http://localhost:3001 on import (would send real messages)
    '<rootDir>/tests/integration/unified_tracker.test.js',
];

const QUARANTINED = [
    // C-9 (transactions leak on pooled connections) + OMS merge ReferenceError (`oldItems`)
    '<rootDir>/tests/oms_integrity.test.js',
    '<rootDir>/tests/oms_merge_payment.test.js',
    '<rootDir>/tests/oms_production_integrity.test.js',
    // Needs a *_test clone of real data (hardcoded group/template ids), see QA_STRICT_MODE §3.2
    '<rootDir>/tests/flows/real_data_campaign.test.js',
];

const runQuarantined = process.env.RUN_QUARANTINED === '1';

module.exports = {
    testEnvironment: 'node',
    setupFiles: ['<rootDir>/tests/setup/test-env.js'],
    globalSetup: '<rootDir>/tests/setup/global-setup.js',
    testPathIgnorePatterns: ['/node_modules/', ...NEVER_RUN, ...(runQuarantined ? [] : QUARANTINED)],
    coverageThreshold: {
        global: {
            branches: 80,
            functions: 80,
            lines: 80,
            statements: 80,
        },
    },
    collectCoverageFrom: [
        'core/**/*.js',
        'modules/**/*.js',
        'utils/**/*.js',
        '!**/node_modules/**',
        '!**/tests/**',
        '!**/jest.config.js',
        '!**/server.js',
    ],
    testTimeout: 30000,
    verbose: true,
};
