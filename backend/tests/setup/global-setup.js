/**
 * Jest globalSetup — rebuilds the isolated *_test database from migrations once per run.
 * Set SKIP_TEST_DB_RESET=1 to reuse the existing test DB (faster local loops).
 */
'use strict';

const { resetTestDb } = require('../../scripts/db/reset-test-db');

module.exports = async () => {
    if (process.env.SKIP_TEST_DB_RESET === '1') return;
    await resetTestDb({ log: () => {} });
};
