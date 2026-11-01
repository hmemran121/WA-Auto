/**
 * ==============================================================================
 * Enterprise PostgreSQL Database Adapter & SQLite Compatibility Bridge
 * EAIOS Production Standard (Zero-Breakage Dual-Driver Database Layer)
 * ==============================================================================
 */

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
        .replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP')
        .replace(/strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now'\)/gi, "TO_CHAR(NOW(), 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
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

    // Sanitize parameters: convert undefined to null
    params = params.map(p => (p === undefined ? null : p));

    return { sql, params, callback };
};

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

        if (isInsert && !hasReturning && !pgSql.includes('ON CONFLICT DO NOTHING')) {
            // Strip trailing semicolon
            pgSql = pgSql.replace(/;\s*$/, '') + ' RETURNING id';
            appendedReturningId = true;
        }

        query(pgSql, params)
            .then((res) => {
                const context = {
                    lastID: (res.rows && res.rows.length > 0 && res.rows[0].id) ? res.rows[0].id : null,
                    changes: res.rowCount || 0
                };
                if (typeof callback === 'function') {
                    callback.call(context, null);
                }
            })
            .catch((err) => {
                // If RETURNING id failed because table has no 'id' column, retry without it
                if (appendedReturningId && err.message && err.message.includes('column "id" does not exist')) {
                    const fallbackSql = transformSqliteQuery(sql);
                    query(fallbackSql, params)
                        .then((res) => {
                            const context = { lastID: null, changes: res.rowCount || 0 };
                            if (typeof callback === 'function') callback.call(context, null);
                        })
                        .catch((retryErr) => {
                            if (typeof callback === 'function') callback.call({}, retryErr);
                            else console.error('[PG-ADAPTER-ERROR]', retryErr);
                        });
                    return;
                }

                if (typeof callback === 'function') {
                    callback.call({}, err);
                } else {
                    console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
                }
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

        query(pgSql, params)
            .then((res) => {
                const row = (res.rows && res.rows.length > 0) ? res.rows[0] : undefined;
                if (typeof callback === 'function') {
                    callback(null, row);
                }
            })
            .catch((err) => {
                if (typeof callback === 'function') {
                    callback(err, null);
                } else {
                    console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
                }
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

        query(pgSql, params)
            .then((res) => {
                const rows = res.rows || [];
                if (typeof callback === 'function') {
                    callback(null, rows);
                }
            })
            .catch((err) => {
                if (typeof callback === 'function') {
                    callback(err, []);
                } else {
                    console.error('[PG-ADAPTER-ERROR]', err.message, 'Query:', pgSql);
                }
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
        query(sql)
            .then(() => {
                if (typeof callback === 'function') callback(null);
            })
            .catch((err) => {
                if (typeof callback === 'function') callback(err);
            });
    }

    /**
     * Emulates db.serialize(callback)
     */
    serialize(callback) {
        if (typeof callback === 'function') callback();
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
    transformSqliteQuery
};

