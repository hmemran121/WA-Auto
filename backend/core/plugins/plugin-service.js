/**
 * ==============================================================================
 * Enterprise Plugin Service (EAIOS Production Standard)
 * Multi-tenant Lifecycle, Database Persistence, Dynamic Toggling & Seed Engine
 * ==============================================================================
 */

const { SYSTEM_PLUGINS } = require('./plugin-registry');
const { query } = require('../database/db-pg');
const dbUtils = require('../../db');

class PluginService {
    constructor() {
        this.initialized = false;
        this.cache = new Map(); // tenantId -> Set(activePluginIds)
    }

    /**
     * Initializes tables and seeds default plugins (Dual SQLite / PostgreSQL support)
     */
    async init() {
        if (this.initialized) return;

        try {
            const isPg = process.env.DB_DRIVER === 'postgres' || !process.env.DB_DRIVER;

            if (isPg) {
                await query(`
                    CREATE TABLE IF NOT EXISTS plugins (
                        id VARCHAR(64) PRIMARY KEY,
                        name VARCHAR(128) NOT NULL,
                        tagline VARCHAR(255),
                        description TEXT,
                        category VARCHAR(64) DEFAULT 'General',
                        icon VARCHAR(64) DEFAULT 'Package',
                        version VARCHAR(32) DEFAULT '1.0.0',
                        author VARCHAR(128) DEFAULT 'WA-Auto Enterprise',
                        is_core BOOLEAN DEFAULT FALSE,
                        status VARCHAR(32) DEFAULT 'available',
                        badge VARCHAR(32) DEFAULT 'PRO',
                        menu_item JSONB DEFAULT '{}'::jsonb,
                        tags JSONB DEFAULT '[]'::jsonb,
                        features JSONB DEFAULT '[]'::jsonb,
                        pricing JSONB DEFAULT '{}'::jsonb,
                        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                    );
                `);

                await query(`
                    CREATE TABLE IF NOT EXISTS tenant_plugins (
                        id SERIAL PRIMARY KEY,
                        tenant_id VARCHAR(64) NOT NULL,
                        plugin_id VARCHAR(64) NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
                        is_enabled BOOLEAN DEFAULT FALSE,
                        settings JSONB DEFAULT '{}'::jsonb,
                        activated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                        UNIQUE(tenant_id, plugin_id)
                    );
                `);

                // Seed system plugins into catalog
                for (const p of SYSTEM_PLUGINS) {
                    await query(`
                        INSERT INTO plugins (id, name, tagline, description, category, icon, version, author, is_core, status, badge, menu_item, tags, features, pricing)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                        ON CONFLICT (id) DO UPDATE SET
                            name = EXCLUDED.name,
                            tagline = EXCLUDED.tagline,
                            description = EXCLUDED.description,
                            category = EXCLUDED.category,
                            icon = EXCLUDED.icon,
                            version = EXCLUDED.version,
                            badge = EXCLUDED.badge,
                            menu_item = EXCLUDED.menu_item,
                            tags = EXCLUDED.tags,
                            features = EXCLUDED.features,
                            pricing = EXCLUDED.pricing;
                    `, [
                        p.id,
                        p.name,
                        p.tagline,
                        p.description,
                        p.category,
                        p.icon,
                        p.version,
                        p.author,
                        p.isCore,
                        p.status,
                        p.badge,
                        JSON.stringify(p.menuItem || {}),
                        JSON.stringify(p.tags || []),
                        JSON.stringify(p.features || []),
                        JSON.stringify(p.pricing || {})
                    ]);
                }

                // Default tenant gets 'fish-business' enabled by default for seamless continuity
                await query(`
                    INSERT INTO tenant_plugins (tenant_id, plugin_id, is_enabled)
                    VALUES ('default', 'fish-business', TRUE)
                    ON CONFLICT (tenant_id, plugin_id) DO NOTHING;
                `);
            } else {
                // SQLite fallback
                await new Promise((resolve) => {
                    dbUtils.db.serialize(() => {
                        dbUtils.db.run(`
                            CREATE TABLE IF NOT EXISTS plugins (
                                id TEXT PRIMARY KEY,
                                name TEXT NOT NULL,
                                tagline TEXT,
                                description TEXT,
                                category TEXT DEFAULT 'General',
                                icon TEXT DEFAULT 'Package',
                                version TEXT DEFAULT '1.0.0',
                                author TEXT DEFAULT 'WA-Auto Enterprise',
                                is_core INTEGER DEFAULT 0,
                                status TEXT DEFAULT 'available',
                                badge TEXT DEFAULT 'PRO',
                                menu_item TEXT DEFAULT '{}',
                                tags TEXT DEFAULT '[]',
                                features TEXT DEFAULT '[]',
                                pricing TEXT DEFAULT '{}',
                                created_at TEXT DEFAULT CURRENT_TIMESTAMP
                            )
                        `);

                        dbUtils.db.run(`
                            CREATE TABLE IF NOT EXISTS tenant_plugins (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                tenant_id TEXT NOT NULL,
                                plugin_id TEXT NOT NULL,
                                is_enabled INTEGER DEFAULT 0,
                                settings TEXT DEFAULT '{}',
                                activated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                                updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                                UNIQUE(tenant_id, plugin_id)
                            )
                        `);

                        // Seed
                        for (const p of SYSTEM_PLUGINS) {
                            dbUtils.db.run(`
                                INSERT OR REPLACE INTO plugins (id, name, tagline, description, category, icon, version, author, is_core, status, badge, menu_item, tags, features, pricing)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            `, [
                                p.id, p.name, p.tagline, p.description, p.category, p.icon, p.version, p.author,
                                p.isCore ? 1 : 0, p.status, p.badge, JSON.stringify(p.menuItem || {}),
                                JSON.stringify(p.tags || []), JSON.stringify(p.features || []), JSON.stringify(p.pricing || {})
                            ]);
                        }

                        dbUtils.db.run(`
                            INSERT OR IGNORE INTO tenant_plugins (tenant_id, plugin_id, is_enabled)
                            VALUES ('default', 'fish-business', 1)
                        `, resolve);
                    });
                });
            }

            this.initialized = true;
            console.log('[EAIOS-PLUGIN] 🧩 Plugin System initialized with', SYSTEM_PLUGINS.length, 'system plugins.');
        } catch (err) {
            console.error('[EAIOS-PLUGIN] ❌ Error initializing plugin tables:', err.message);
        }
    }

    /**
     * Lists all plugins merged with activation state for a given tenant
     */
    async listPlugins(tenantId = 'default') {
        await this.init();

        try {
            const isPg = process.env.DB_DRIVER === 'postgres' || !process.env.DB_DRIVER;
            let rows = [];

            if (isPg) {
                const res = await query(`
                    SELECT 
                        p.*,
                        COALESCE(tp.is_enabled, FALSE) as is_enabled,
                        tp.settings as tenant_settings,
                        tp.activated_at
                    FROM plugins p
                    LEFT JOIN tenant_plugins tp 
                        ON p.id = tp.plugin_id AND tp.tenant_id = $1
                    ORDER BY 
                        CASE WHEN p.id = 'fish-business' THEN 0 ELSE 1 END,
                        p.name ASC;
                `, [tenantId]);
                rows = res.rows;
            } else {
                rows = await new Promise((resolve, reject) => {
                    dbUtils.db.all(`
                        SELECT 
                            p.*,
                            COALESCE(tp.is_enabled, 0) as is_enabled,
                            tp.settings as tenant_settings,
                            tp.activated_at
                        FROM plugins p
                        LEFT JOIN tenant_plugins tp 
                            ON p.id = tp.plugin_id AND tp.tenant_id = ?
                        ORDER BY 
                            CASE WHEN p.id = 'fish-business' THEN 0 ELSE 1 END,
                            p.name ASC
                    `, [tenantId], (err, result) => {
                        if (err) reject(err);
                        else resolve(result || []);
                    });
                });
            }

            // Normalize JSON fields
            return rows.map(r => ({
                id: r.id,
                name: r.name,
                tagline: r.tagline,
                description: r.description,
                category: r.category,
                icon: r.icon,
                version: r.version,
                author: r.author,
                isCore: Boolean(r.is_core),
                status: r.status,
                badge: r.badge,
                isEnabled: Boolean(r.is_enabled),
                menuItem: typeof r.menu_item === 'string' ? JSON.parse(r.menu_item || '{}') : (r.menu_item || {}),
                tags: typeof r.tags === 'string' ? JSON.parse(r.tags || '[]') : (r.tags || []),
                features: typeof r.features === 'string' ? JSON.parse(r.features || '[]') : (r.features || []),
                pricing: typeof r.pricing === 'string' ? JSON.parse(r.pricing || '{}') : (r.pricing || {}),
                tenantSettings: typeof r.tenant_settings === 'string' ? JSON.parse(r.tenant_settings || '{}') : (r.tenant_settings || {}),
                activatedAt: r.activated_at
            }));
        } catch (err) {
            console.error('[EAIOS-PLUGIN] ❌ Error listing plugins:', err.message);
            // In-memory fallback
            return SYSTEM_PLUGINS.map(p => ({
                ...p,
                isEnabled: p.id === 'fish-business'
            }));
        }
    }

    /**
     * Returns only the enabled plugins for a tenant (used by client navigation bootstrap)
     */
    async getActivePlugins(tenantId = 'default') {
        const all = await this.listPlugins(tenantId);
        return all.filter(p => p.isEnabled);
    }

    /**
     * Toggles a plugin ON or OFF for a tenant
     */
    async togglePlugin(tenantId = 'default', pluginId, isEnabled = true) {
        await this.init();

        const exists = SYSTEM_PLUGINS.find(p => p.id === pluginId);
        if (!exists) {
            throw new Error(`Plugin '${pluginId}' does not exist in registry.`);
        }

        try {
            const isPg = process.env.DB_DRIVER === 'postgres' || !process.env.DB_DRIVER;

            if (isPg) {
                await query(`
                    INSERT INTO tenant_plugins (tenant_id, plugin_id, is_enabled, updated_at)
                    VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                    ON CONFLICT (tenant_id, plugin_id) DO UPDATE SET
                        is_enabled = EXCLUDED.is_enabled,
                        updated_at = CURRENT_TIMESTAMP;
                `, [tenantId, pluginId, Boolean(isEnabled)]);
            } else {
                await new Promise((resolve, reject) => {
                    dbUtils.db.run(`
                        INSERT INTO tenant_plugins (tenant_id, plugin_id, is_enabled, updated_at)
                        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(tenant_id, plugin_id) DO UPDATE SET
                            is_enabled = excluded.is_enabled,
                            updated_at = CURRENT_TIMESTAMP
                    `, [tenantId, pluginId, isEnabled ? 1 : 0], (err) => {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            }

            // Invalidate cache
            this.cache.delete(tenantId);
            this.invalidateTenantKey(tenantId);

            return {
                success: true,
                tenantId,
                pluginId,
                isEnabled: Boolean(isEnabled),
                message: isEnabled 
                    ? `Extension '${exists.name}' activated successfully.` 
                    : `Extension '${exists.name}' deactivated.`
            };
        } catch (err) {
            console.error(`[EAIOS-PLUGIN] ❌ Error toggling plugin ${pluginId}:`, err.message);
            throw err;
        }
    }

    /**
     * Checks if a plugin is currently enabled for a given tenant
     */
    async isPluginEnabled(tenantId = 'default', pluginId) {
        // Fast in-memory check
        if (this.cache.has(tenantId)) {
            return this.cache.get(tenantId).has(pluginId);
        }

        const activeList = await this.getActivePlugins(tenantId);
        const set = new Set(activeList.map(p => p.id));
        this.cache.set(tenantId, set);
        return set.has(pluginId);
    }

    /**
     * Which tenant_plugins key applies to an authenticated tenant. A tenant without rows of its own
     * inherits the platform 'default' configuration (single-tenant go-live: Fresh Flow BD's plugins
     * live under 'default'); once a SuperAdmin toggles a plugin for that tenant, it gets its own rows.
     * @param {string|null|undefined} tenantId authenticated tenant (never a client-supplied value)
     */
    async resolveTenantKey(tenantId) {
        if (!tenantId || tenantId === 'default') return 'default';
        if (!this.tenantKeyCache) this.tenantKeyCache = new Map();
        if (this.tenantKeyCache.has(tenantId)) return this.tenantKeyCache.get(tenantId);
        await this.init();
        const res = await query('SELECT 1 FROM tenant_plugins WHERE tenant_id = $1 LIMIT 1', [String(tenantId)]);
        const key = res.rows.length > 0 ? String(tenantId) : 'default';
        this.tenantKeyCache.set(tenantId, key);
        return key;
    }

    invalidateTenantKey(tenantId) {
        if (this.tenantKeyCache) this.tenantKeyCache.delete(tenantId);
    }
}

const pluginService = new PluginService();

module.exports = {
    pluginService
};

