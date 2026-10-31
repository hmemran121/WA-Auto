const { Client } = require('pg');
require('dotenv').config();

const initDatabase = async () => {
    console.log('Connecting to default PostgreSQL instance...');
    const client = new Client({
        host: process.env.PG_HOST || 'localhost',
        port: parseInt(process.env.PG_PORT || '5432', 10),
        database: 'postgres', // Connect to default maintenance database
        user: process.env.PG_USER || 'postgres',
        password: process.env.PG_PASSWORD || 'admin121',
    });

    try {
        await client.connect();
        console.log('✅ Connected to PostgreSQL maintenance database successfully.');

        const dbName = process.env.PG_DATABASE || 'wa_auto_prod';
        const checkRes = await client.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);

        if (checkRes.rows.length === 0) {
            console.log(`Creating database "${dbName}"...`);
            await client.query(`CREATE DATABASE "${dbName}";`);
            console.log(`🎉 Database "${dbName}" created successfully!`);
        } else {
            console.log(`ℹ️ Database "${dbName}" already exists.`);
        }
    } catch (err) {
        console.error('❌ Failed to connect/create database:', err.message);
        process.exit(1);
    } finally {
        await client.end();
    }
};

initDatabase();

