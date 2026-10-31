const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const db = new sqlite3.Database(path.join(__dirname, '../data.db'));

db.all("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", (err, rows) => {
    if (err) {
        console.error('Error reading sqlite_master:', err);
        process.exit(1);
    }
    const output = rows.map(r => `/* TABLE: ${r.name} */\n${r.sql};\n`).join('\n');
    fs.writeFileSync(path.join(__dirname, 'sqlite_tables.sql'), output);
    console.log(`Successfully extracted ${rows.length} tables to sqlite_tables.sql`);
    db.close();
});

