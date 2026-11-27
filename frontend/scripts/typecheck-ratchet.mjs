#!/usr/bin/env node
/**
 * typecheck-ratchet.mjs — TypeScript gate that can be green today and only gets stricter.
 *
 * Runs `tsc -p .` and compares the error count with typecheck-baseline.json:
 *   - more errors than the baseline  -> exit 1 (a change introduced new type errors)
 *   - fewer errors                    -> exit 0, and asks you to lower the baseline in the same PR
 * Goal: drive maxErrors to 0, then replace this with a plain `tsc -p .` in CI.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');
const { maxErrors } = JSON.parse(readFileSync(path.join(root, 'typecheck-baseline.json'), 'utf8'));

const result = spawnSync(process.execPath, [tscBin, '-p', '.'], { cwd: root, encoding: 'utf8' });
const output = `${result.stdout || ''}${result.stderr || ''}`;
const errors = output.split('\n').filter((line) => /error TS\d+/.test(line));

if (errors.length > maxErrors) {
    console.error(output);
    console.error(`\n[typecheck] ${errors.length} errors, baseline allows ${maxErrors}. Fix the new errors above.`);
    process.exit(1);
}
if (errors.length < maxErrors) {
    console.log(`[typecheck] ${errors.length} errors (baseline ${maxErrors}). Please lower "maxErrors" in typecheck-baseline.json to ${errors.length}.`);
} else {
    console.log(`[typecheck] ${errors.length} errors, matches baseline.`);
}
