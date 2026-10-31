const { query, pool } = require('../core/database/db-pg');

const sql = `
-- Group Concat Compatibility Aggregate Function for SQLite compatibility
CREATE OR REPLACE FUNCTION _group_concat_transfn(state text, val anyelement)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN state IS NULL THEN val::text ELSE state || ',' || val::text END;
$$;

CREATE OR REPLACE AGGREGATE group_concat(anyelement) (
    SFUNC = _group_concat_transfn,
    STYPE = text
);

-- Group Concat with custom delimiter
CREATE OR REPLACE FUNCTION _group_concat_delim_transfn(state text, val anyelement, delim text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN state IS NULL THEN val::text ELSE state || delim || val::text END;
$$;

CREATE OR REPLACE AGGREGATE group_concat(anyelement, text) (
    SFUNC = _group_concat_delim_transfn,
    STYPE = text
);
`;

query(sql)
    .then(() => {
        console.log('✅ PostgreSQL SQLite compatibility functions installed successfully!');
        return pool.end();
    })
    .catch((err) => {
        console.error('❌ Error installing functions:', err.message);
        return pool.end();
    });

