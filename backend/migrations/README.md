# Database migrations

Schema changes are managed with [node-pg-migrate](https://github.com/salsita/node-pg-migrate) using plain
SQL files in this folder. **This folder is the source of truth for the schema.**
`scripts/schema.postgres.sql` is kept for reference only and is no longer applied by anything new.

## Commands (run from `backend/`)

| Command | What it does |
|---|---|
| `npm run db:migrate -- up` | Apply pending migrations to the DB configured in `.env` (`PG_*` or `DATABASE_URL`). |
| `npm run db:migrate -- create <name>` | Create a new empty SQL migration (`-- Up Migration` / `-- Down Migration`). |
| `npm run test:db:reset` | Drop and rebuild the isolated `*_test` database from all migrations. |
| `node scripts/db/schema-compare.js <dbA> <dbB>` | Read-only schema comparison (columns, indexes, constraints, functions). |

`down` / `redo` are blocked unless `ALLOW_MIGRATE_DOWN=1`: on live financial data, restore from backup instead.

## Baseline (`1764201600000_baseline.sql`)

A schema-only snapshot of the live `wa_auto_prod` database taken on 2026-11-27 (PostgreSQL 16.15) and
converted with `scripts/db/make-baseline.js`. Verified with `schema-compare.js`: a database built from
migrations is identical to the live one (440 columns, 65 indexes, 101 constraints, 50 functions).

**Existing databases already have this schema.** Do not run the baseline there; record it as applied once:

```bash
npm run db:migrate -- up 1 --fake
```

This only creates the `pgmigrations` bookkeeping table and one row in it. Take a backup first anyway.
New databases (test, a fresh VPS) simply run `npm run db:migrate -- up`.

## Known drift found while building the baseline

`scripts/schema.postgres.sql` differs from the live schema only by two tables that
`core/plugins/plugin-service.js` creates at runtime: `plugins` and `tenant_plugins`.
Note `tenant_plugins.tenant_id` is `VARCHAR(64)` while `tenants.id` is `UUID` — to be resolved when
tenant scoping is tightened (Phase B, repositories with `tenant_id`).

## Rules for new migrations

- One concern per migration; name it after the change (`add_customer_ledger`, `stock_quantity_numeric`).
- Never edit a migration that has been applied anywhere; add a new one.
- Every migration must pass `npm test` (which rebuilds the test DB from scratch) before merge.
- Data-changing migrations need a pre-check query in the PR description and a backup step in the runbook.
