/**
 * ==============================================================================
 * Enterprise PostgreSQL Database Adapter & SQLite Compatibility Bridge
 * EAIOS Production Standard (Zero-Breakage Dual-Driver Database Layer)
 * ==============================================================================
 */

const { AsyncLocalStorage } = require('async_hooks');
const { pool, query } = require('./db-pg');

/**
 * Transforms an SQLite query string into PostgreSQL 16 compatible SQL.
 * 1. Replaces '?' placeholders with '$1', '$2', ... outside of string literals.
 * 2. Translates 'INSERT OR IGNORE INTO' to 'INSERT INTO ... ON CONFLICT DO NOTHING'.
 * 3. Translates SQLite date functions (datetime('now'), strftime) to PostgreSQL equivalents.
 * 4. Fixes SQLite double-quoted string literals in VALUES (e.g. "payment" -> 'payment').
 * 
 * @param {string} sql 
 * @returns {string}
 */
/** Maps SQLite strftime tokens to PostgreSQL TO_CHAR patterns (the subset this codebase uses). */
const sqliteToPgDateFormat = (fmt) => fmt
    .replace(/%Y/g, 'YYYY')
    .replace(/%m/g, 'MM')
    .replace(/%d/g, 'DD')
    .replace(/%H/g, 'HH24')
    .replace(/%M/g, 'MI')
    .replace(/%S/g, 'SS')
    .replace(/%w/g, 'D');

const transformSqliteQuery = (sql) => {
    if (!sql || typeof sql !== 'string') return sql;

    let cleanSql = sql.trim();

    // 1. Ignore PRAGMA statements (SQLite specific)
    if (/^PRAGMA\s+/i.test(cleanSql)) {
        return 'SELECT 1 as pragma_noop;';
    }

    // 2. Translate 'INSERT OR IGNORE INTO' -> 'INSERT INTO ... ON CONFLICT DO NOTHING'
    let hasInsertOrIgnore = false;
    if (/^INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(cleanSql)) {
        cleanSql = cleanSql.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\s+/i, 'INSERT INTO ');
        hasInsertOrIgnore = true;
    }

    // 3. Translate 'INSERT OR REPLACE INTO' -> 'INSERT INTO ...'
    if (/^INSERT\s+OR\s+REPLACE\s+INTO\s+/i.test(cleanSql)) {
        cleanSql = cleanSql.replace(/^INSERT\s+OR\s+REPLACE\s+INTO\s+/i, 'INSERT INTO ');
        hasInsertOrIgnore = true; // Fallback to safe conflict handling
    }

    // 4. Translate SQLite date/time functions
    cleanSql = cleanSql
        .replace(/datetime\('now',\s*'-?(\d+)\s*(seconds?|minutes?|hours?|days?)'\)/gi, "(NOW() - INTERVAL '$1 $2')")
        .replace(/datetime\('now',\s*'\+(\d+)\s*(seconds?|minutes?|hours?|days?)'\)/gi, "(NOW() + INTERVAL '$1 $2')")
        .replace(/date\('now',\s*'-?(\d+)\s*(days?|months?|years?)'\)/gi, "(CURRENT_DATE - INTERVAL '$1 $2')")
        .replace(/date\('now',\s*'\+(\d+)\s*(days?|months?|years?)'\)/gi, "(CURRENT_DATE + INTERVAL '$1 $2')")
        // date('now', ?) / datetime('now', ?) with a bound modifier such as '-7 days'
        .replace(/date\('now',\s*\?\)/gi, '(CURRENT_DATE + CAST(? AS INTERVAL))')
        .replace(/datetime\('now',\s*\?\)/gi, '(NOW() + CAST(? AS INTERVAL))')
        .replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP')
        // "now" as an ISO string: on PostgreSQL these columns are TIMESTAMPTZ, so use a real timestamp
        // (TO_CHAR text cannot be assigned to a timestamptz column).
        .replace(/strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now'\)/gi, 'CURRENT_TIMESTAMP')
        // strftime('<fmt>', column) -> TO_CHAR(column, '<pg fmt>') (e.g. peak-hour / per-day grouping)
        .replace(/strftime\('([^']+)',\s*([A-Za-z_][\w.]*)\)/gi, (m, fmt, col) => `TO_CHAR(${col}, '${sqliteToPgDateFormat(fmt)}')`)
        .replace(/strftime\([^)]+\)/gi, 'CURRENT_TIMESTAMP');

    // 5. Replace '?' with '$1', '$2'... taking care of string literals
    let paramIndex = 1;
    let inSingleQuote = false;
    let transformed = '';

    for (let i = 0; i < cleanSql.length; i++) {
        const char = cleanSql[i];
        const nextChar = cleanSql[i + 1];

        // Handle escaping inside single quotes: ''
        if (char === "'") {
            if (inSingleQuote && nextChar === "'") {
                transformed += "''";
                i++; // skip next quote
                continue;
            }
            inSingleQuote = !inSingleQuote;
            transformed += char;
            continue;
        }

        if (!inSingleQuote && char === '?') {
            transformed += `$${paramIndex++}`;
        } else {
            transformed += char;
        }
    }

    // 6. Append 'ON CONFLICT DO NOTHING' if it was INSERT OR IGNORE and does not already have ON CONFLICT
    if (hasInsertOrIgnore && !/ON\s+CONFLICT/i.test(transformed)) {
        // Strip trailing semicolon if present
        transformed = transformed.replace(/;\s*$/, '');
        transformed += ' ON CONFLICT DO NOTHING';
    }

    // 7. Fix invalid double-quoted values in VALUES clause: e.g. VALUES (?, "payment", ?) -> VALUES (?, 'payment', ?)
    transformed = transformed.replace(/VALUES\s*\(([^)]+)\)/i, (match, contents) => {
        const fixed = contents.replace(/"([a-zA-Z0-9_]+)"/g, "'$1'");
        return `VALUES (${fixed})`;
    });

    return transformed;
};

/**
 * Normalizes query arguments (sql, params, callback)
 * Supports both array params db.run(sql, [p1, p2], cb) and variadic db.run(sql, p1, p2, cb)
 */
const normalizeArgs = (args) => {
    const sql = args[0];
    let params = [];
    let callback = null;

    if (args.length <= 1) {
        return { sql, params: [], callback: null };
    }

    // Check if the last argument is a callback function
    const lastArg = args[args.length - 1];
    let endIndex = args.length;
    if (typeof lastArg === 'function') {
        callback = lastArg;
        endIndex = args.length - 1;
    }

    // Arguments between index 1 and endIndex are parameters
    const paramArgs = args.slice(1, endIndex);

    if (paramArgs.length === 1 && Array.isArray(paramArgs[0])) {
        params = paramArgs[0];
    } else {
        params = paramArgs;
    }

    // Sanitize parameters:
    //  - undefined -> null
    //  - arrays / plain objects -> JSON text. node-pg would send a JS array as a PostgreSQL ARRAY
    //    literal ('{...}'), which is invalid for the JSONB columns this legacy code writes (e.g.
    //    unchanged `variants` read back from the DB). The legacy SQLite-style code never passes
    //    real SQL array parameters, so this is safe here (native db-pg queries are unaffected).
    params = params.map((p) => {
        if (p === undefined) return null;
        if (Array.isArray(p)) return JSON.stringify(p);
        if (p && typeof p === 'object' && Object.getPrototypeOf(p) === Object.prototype) return JSON.stringify(p);
        return p;
    });

    return { sql, params, callback };
};

/**
 * ------------------------------------------------------------------------------
 * Transaction routing (fix for audit finding C-9)
 * ------------------------------------------------------------------------------
 * SQLite code wraps transactions as:
 *     db.serialize(() => { db.run('BEGIN TRANSACTION'); ...callbacks...; db.run('COMMIT'); })
 * On a connection pool every statement used to go to an arbitrary connection, so BEGIN, the work
 * and COMMIT landed on different sessions: nothing was atomic and connections were left
 * "idle in transaction" holding locks.
 *
 * Now each serialize() call opens an AsyncLocalStorage scope. A BEGIN inside that scope checks out
 * ONE dedicated client; every statement issued from the same callback chain runs on it until
 * COMMIT/ROLLBACK, which closes the scope immediately (later statements go back to the pool) and
 * releases the client once the server answers. A COMMIT of a transaction that had a failed
 * statement reports an error instead of silently rolling back.
 */
const TX_MAX_OPEN_MS = parseInt(process.env.PG_TX_MAX_OPEN_MS || '30000', 10);

const txStorage = new AsyncLocalStorage();

const isBegin = (sql) => /^\s*BEGIN(\s+(TRANSACTION|WORK))?\s*;?\s*$/i.test(sql);
const isCommit = (sql) => /^\s*(COMMIT|END)(\s+(TRANSACTION|WORK))?\s*;?\s*$/i.test(sql);
const isRollback = (sql) => /^\s*ROLLBACK(\s+(TRANSACTION|WORK))?\s*;?\s*$/i.test(sql);

const finishTransaction = (tx, sqlVerb) => {
    tx.open = false; // synchronous: anything issued after this point uses the pool
    clearTimeout(tx.watchdog);
    tx.finished = tx.clientPromise.then(async (client) => {
        try {
            const res = await client.query(sqlVerb);
            client.release();
            return res;
        } catch (err) {
            client.release(err); // destroy a broken connection instead of returning it to the pool
            throw err;
        }
    });
    return tx.finished;
};

const beginTransaction = (scope) => {
    const tx = { open: true, firstError: null, clientPromise: null, watchdog: null };
    tx.clientPromise = pool.connect().then(async (client) => {
        try {
            await client.query('BEGIN');
            return client;
        } catch (err) {
            client.release(err);
            throw err;
        }
    });
    tx.clientPromise.catch(() => { tx.open = false; });
    tx.watchdog = setTimeout(() => {
        if (!tx.open) return;
        console.error(`[PG-ADAPTER] Transaction left open for ${TX_MAX_OPEN_MS}ms without COMMIT/ROLLBACK. Rolling back to free locks.`);
        finishTransaction(tx, 'ROLLBACK').catch(() => {});
    }, TX_MAX_OPEN_MS);
    if (typeof tx.watchdog.unref === 'function') tx.watchdog.unref();
    scope.tx = tx;
    return tx.clientPromise.then(() => ({ command: 'BEGIN', rowCount: 0, rows: [] }));
};

/**
 * Executes one statement, routing it to the current transaction's client when one is open.
 * @returns {Promise<import('pg').QueryResult>}
 */
const execute = (pgSql, params) => {
    const scope = txStorage.getStore();
    const tx = scope && scope.tx && scope.tx.open ? scope.tx : null;

    if (isBegin(pgSql)) {
        if (!scope) {
            return Promise.reject(new Error('[PG-ADAPTER] BEGIN outside db.serialize() is not supported; use withTransaction() from db-pg.js.'));
        }
        if (tx) return Promise.reject(new Error('[PG-ADAPTER] Nested BEGIN: a transaction is already open in this scope.'));
        return beginTransaction(scope);
    }

    if (isCommit(pgSql) || isRollback(pgSql)) {
        if (!tx) {
            // Same as PostgreSQL's "no transaction in progress" warning: harmless no-op.
            return Promise.resolve({ command: isCommit(pgSql) ? 'COMMIT' : 'ROLLBACK', rowCount: 0, rows: [] });
        }
        if (isRollback(pgSql)) return finishTransaction(tx, 'ROLLBACK');
        return finishTransaction(tx, 'COMMIT').then((res) => {
            if (tx.firstError || (res && res.command === 'ROLLBACK')) {
                const cause = tx.firstError ? tx.firstError.message : 'a statement failed';
                const err = new Error(`[PG-ADAPTER] Transaction rolled back because ${cause}`);
                err.cause = tx.firstError;
                throw err;
            }
            return res;
        });
    }

    if (tx) {
        return tx.clientPromise
            .then((client) => client.query(pgSql, params))
            .catch((err) => {
                if (!tx.firstError) tx.firstError = err;
                console.error('[PG-ADAPTER-ERROR] (in transaction)', err.message, 'Query:', pgSql.substring(0, 120));
                throw err;
            });
    }

    // Read-your-writes: code such as `db.run('COMMIT'); db.get('SELECT ...')` issues the read before
    // the COMMIT has finished. Make statements from the same scope wait for it, so they see the data.
    const finishing = scope && scope.tx && !scope.tx.open ? scope.tx.finished : null;
    if (finishing) {
        const after = () => query(pgSql, params);
        return finishing.then(after, after);
    }

    return query(pgSql, params);
};

/** Runs fn with no transaction scope (used by the db.js mutex so queued tasks never inherit one). */
const runOutsideTransaction = (fn) => txStorage.run(undefined, fn);

class PostgresAdapter {
    constructor() {
        this.isPostgres = true;
    }

    /**
     * Emulates db.run(sql, params, callback)
     * Provides { lastID, changes } in the callback's `this` context
     */
    run(...args) {
        const { sql, params, callback } = normalizeArgs(args);
        let pgSql = transformSqliteQuery(sql);

        // Check if INSERT statement without RETURNING id
        const isInsert = /^\s*INSERT\s+INTO\s+/i.test(pgSql);
        const hasReturning = /RETURNING\s+/i.test(pgSql);
        let appendedReturningId = false;

        if (isInsert && !hasReturning) {
            pgSql = pgSql.replace(/;\s*$/, '') + ' RETURNING id';
            appendedReturningId = true;
        }

        const report = (err, res) => {
            const context = err ? {} : {
                lastID: (res && res.rows && res.rows.length > 0 && res.rows[0].id) ? res.rows[0].id : null,
                changes: (res && res.rowCount) || 0,
            };
            if (typeof callback === 'function') callback.call(context, err || null);
            else if (err) console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
        };

        execute(pgSql, params)
            .then((res) => report(null, res))
            .catch((err) => {
                // If RETURNING id failed because the table has no 'id' column, retry without it.
                // (Not possible inside a transaction: the failed statement already aborted it.)
                const scope = txStorage.getStore();
                const inTx = scope && scope.tx && scope.tx.open;
                if (appendedReturningId && !inTx && err.message && err.message.includes('column "id" does not exist')) {
                    execute(transformSqliteQuery(sql), params)
                        .then((res) => report(null, { rows: [], rowCount: res.rowCount }))
                        .catch((retryErr) => report(retryErr));
                    return;
                }
                report(err);
            });

        return this;
    }

    /**
     * Emulates db.get(sql, params, callback)
     * Returns a single row or undefined
     */
    get(...args) {
        const { sql, params, callback } = normalizeArgs(args);
        const pgSql = transformSqliteQuery(sql);

        execute(pgSql, params)
            .then((res) => {
                const row = (res.rows && res.rows.length > 0) ? res.rows[0] : undefined;
                if (typeof callback === 'function') callback(null, row);
            })
            .catch((err) => {
                if (typeof callback === 'function') callback(err, null);
                else console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
            });

        return this;
    }

    /**
     * Emulates db.all(sql, params, callback)
     * Returns an array of rows
     */
    all(...args) {
        const { sql, params, callback } = normalizeArgs(args);
        const pgSql = transformSqliteQuery(sql);

        execute(pgSql, params)
            .then((res) => {
                if (typeof callback === 'function') callback(null, res.rows || []);
            })
            .catch((err) => {
                if (typeof callback === 'function') callback(err, []);
                else console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
            });

        return this;
    }

    /**
     * Emulates db.prepare(sql)
     */
    prepare(sql) {
        const self = this;
        return {
            run: (...args) => {
                self.run(sql, ...args);
                return this;
            },
            get: (...args) => {
                self.get(sql, ...args);
                return this;
            },
            all: (...args) => {
                self.all(sql, ...args);
                return this;
            },
            finalize: (cb) => {
                if (typeof cb === 'function') cb(null);
            }
        };
    }

    /**
     * Emulates db.exec(sql, callback)
     */
    exec(sql, callback) {
        execute(sql, [])
            .then(() => {
                if (typeof callback === 'function') callback(null);
            })
            .catch((err) => {
                if (typeof callback === 'function') callback(err);
            });
    }

    /**
     * Emulates db.serialize(callback): opens a fresh transaction scope for the callback chain.
     */
    serialize(callback) {
        if (typeof callback === 'function') txStorage.run({ tx: null }, callback);
    }

    /**
     * Emulates db.parallelize(callback)
     */
    parallelize(callback) {
        if (typeof callback === 'function') callback();
    }

    close(callback) {
        pool.end().then(() => {
            if (typeof callback === 'function') callback(null);
        }).catch(err => {
            if (typeof callback === 'function') callback(err);
        });
    }
}

module.exports = {
    PostgresAdapter,
    transformSqliteQuery,
    runOutsideTransaction,
};
