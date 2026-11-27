#!/usr/bin/env node
/**
 * list-routes.js — prints every Express route (METHOD /path) registered by server.js.
 * Loads the app in test mode against the *_test database; never listens on a port.
 *   node scripts/dev/list-routes.js
 */
'use strict';

process.env.NODE_ENV = 'test';
require('../../tests/setup/test-env');

const { collectRoutes } = require('../../core/auth/route-introspection');
const app = require('../../server');

for (const r of collectRoutes(app)) console.log(`${r.method} ${r.path}`);
process.exit(0);
