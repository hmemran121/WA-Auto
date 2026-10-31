const { transformSqliteQuery, PostgresAdapter } = require('../../core/database/db-adapter');

describe('Universal Database Adapter & SQL Transformation Engine', () => {

    test('transforms single placeholder correctly', () => {
        const sql = 'SELECT * FROM customers WHERE number = ?';
        const expected = 'SELECT * FROM customers WHERE number = $1';
        expect(transformSqliteQuery(sql)).toBe(expected);
    });

    test('transforms multiple placeholders sequentially', () => {
        const sql = 'SELECT * FROM orders WHERE customer_number = ? AND status = ? AND total_amount > ?';
        const expected = 'SELECT * FROM orders WHERE customer_number = $1 AND status = $2 AND total_amount > $3';
        expect(transformSqliteQuery(sql)).toBe(expected);
    });

    test('preserves question marks inside string literals', () => {
        const sql = "SELECT * FROM messages WHERE text LIKE '%why?%' AND id = ?";
        const expected = "SELECT * FROM messages WHERE text LIKE '%why?%' AND id = $1";
        expect(transformSqliteQuery(sql)).toBe(expected);
    });

    test('transforms INSERT OR IGNORE INTO to ON CONFLICT DO NOTHING', () => {
        const sql = 'INSERT OR IGNORE INTO customers (name, number) VALUES (?, ?)';
        const transformed = transformSqliteQuery(sql);
        expect(transformed).toContain('INSERT INTO customers (name, number) VALUES ($1, $2)');
        expect(transformed).toContain('ON CONFLICT DO NOTHING');
    });

    test('converts PRAGMA into safe no-op query', () => {
        const sql = 'PRAGMA journal_mode = WAL;';
        const transformed = transformSqliteQuery(sql);
        expect(transformed).toBe('SELECT 1 as pragma_noop;');
    });

    test('live PostgresAdapter get and all work seamlessly against PostgreSQL 16', (done) => {
        const adapter = new PostgresAdapter();

        adapter.get('SELECT COUNT(*) as count FROM customers', [], (err, row) => {
            expect(err).toBeNull();
            expect(row).toBeDefined();
            expect(parseInt(row.count, 10)).toBeGreaterThanOrEqual(0);

            adapter.all('SELECT id, name FROM customers LIMIT 2', [], (errAll, rows) => {
                expect(errAll).toBeNull();
                expect(Array.isArray(rows)).toBe(true);
                done();
            });
        });
    });

    test('live PostgresAdapter prepare statement pattern works', (done) => {
        const adapter = new PostgresAdapter();
        const stmt = adapter.prepare('SELECT id, name FROM customers WHERE id = ?');

        stmt.get(6345, (err, row) => {
            expect(err).toBeNull();
            // Even if not found or found, err is null
            stmt.finalize();
            done();
        });
    });
});

