-- ==============================================================================
-- Enterprise PostgreSQL 16 Schema for WA-Auto (EAIOS Production Standard)
-- Compatible with Native PostgreSQL on Ubuntu 24.04 LTS
-- ==============================================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Compatibility Functions for SQLite GROUP_CONCAT
CREATE OR REPLACE FUNCTION _group_concat_transfn(state text, val anyelement)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN state IS NULL THEN val::text ELSE state || ',' || val::text END;
$$;

CREATE OR REPLACE AGGREGATE group_concat(anyelement) (
    SFUNC = _group_concat_transfn,
    STYPE = text
);

CREATE OR REPLACE FUNCTION _group_concat_delim_transfn(state text, val anyelement, delim text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN state IS NULL THEN val::text ELSE state || delim || val::text END;
$$;

CREATE OR REPLACE AGGREGATE group_concat(anyelement, text) (
    SFUNC = _group_concat_delim_transfn,
    STYPE = text
);

-- ==============================================================================
-- 1. GLOBAL SAAS PLATFORM & SECURITY LAYER
-- ==============================================================================

-- Tenants / Business Workspaces
CREATE TABLE IF NOT EXISTS tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_name VARCHAR(150) NOT NULL,
    slug VARCHAR(100) UNIQUE NOT NULL,
    industry VARCHAR(50) DEFAULT 'fish_business', -- 'fish_business', 'ecommerce', 'retail', 'services'
    plan_tier VARCHAR(50) DEFAULT 'pro', -- 'starter', 'pro', 'enterprise'
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'expired')),
    monthly_msg_limit INT DEFAULT 20000,
    current_month_usage INT DEFAULT 0,
    custom_domain VARCHAR(150),
    settings JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Users (SuperAdmin, Managers, Operators, Accountants)
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
    name VARCHAR(100) NOT NULL,
    email VARCHAR(150) UNIQUE NOT NULL,
    phone VARCHAR(30) UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(30) NOT NULL DEFAULT 'operator' CHECK (role IN ('superadmin', 'manager', 'operator', 'accountant')),
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'pending')),
    avatar_url TEXT,
    last_login_at TIMESTAMPTZ,
    last_login_ip VARCHAR(45),
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Active User Sessions & Refresh Tokens
CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash VARCHAR(255) NOT NULL,
    user_agent TEXT,
    ip_address VARCHAR(45),
    expires_at TIMESTAMPTZ NOT NULL,
    is_revoked BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Global System Announcements & Broadcast Alerts (SuperAdmin Control)
CREATE TABLE IF NOT EXISTS system_announcements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(200) NOT NULL,
    message TEXT NOT NULL,
    type VARCHAR(30) DEFAULT 'info' CHECK (type IN ('info', 'warning', 'maintenance', 'billing_alert')),
    target_role VARCHAR(50) DEFAULT 'all',
    target_tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    is_active BOOLEAN DEFAULT TRUE,
    starts_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Audit Logs for Critical Operations
CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
    action VARCHAR(100) NOT NULL,
    resource VARCHAR(100) NOT NULL,
    resource_id TEXT,
    details JSONB DEFAULT '{}'::jsonb,
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- ==============================================================================
-- 2. CRM, CUSTOMERS & CONTACT GROUPS
-- ==============================================================================

CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(150),
    number VARCHAR(50) UNIQUE NOT NULL,
    tags JSONB DEFAULT '[]'::jsonb,
    engagement_score INT DEFAULT 0,
    email VARCHAR(150),
    address TEXT,
    city VARCHAR(100),
    company_name VARCHAR(150),
    last_purchase TIMESTAMPTZ,
    ai_paused INT DEFAULT 0,
    handover_requested INT DEFAULT 0,
    lifecycle_stage VARCHAR(50) DEFAULT 'lead',
    lifetime_value NUMERIC(15, 2) DEFAULT 0.00,
    sentiment_score INT DEFAULT 100,
    funnel_notes TEXT,
    ai_memory_summary TEXT,
    last_summary_at TIMESTAMPTZ,
    interest_score INT DEFAULT 0,
    price_sensitivity_score INT DEFAULT 0,
    loyalty_score INT DEFAULT 0,
    previous_due NUMERIC(15, 2) DEFAULT 0.00,
    saved_addresses JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS groups (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_group_tenant_name UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS contact_groups (
    contact_id INT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    group_id INT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (contact_id, group_id)
);

-- ==============================================================================
-- 3. WHATSAPP ENGINE, SESSIONS, MESSAGES & QUEUES
-- ==============================================================================

CREATE TABLE IF NOT EXISTS whatsapp_accounts (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    wid VARCHAR(100) UNIQUE,
    number VARCHAR(50),
    name VARCHAR(100),
    platform VARCHAR(50) DEFAULT 'whatsapp_web',
    last_active TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(30) DEFAULT 'disconnected'
);

CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    number VARCHAR(50) NOT NULL,
    text TEXT,
    timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(30),
    type VARCHAR(30) DEFAULT 'sent',
    whatsapp_id VARCHAR(100),
    media_path TEXT,
    media_type VARCHAR(50),
    reaction VARCHAR(20),
    quoted_msg_body TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    campaign_id INT
);

CREATE TABLE IF NOT EXISTS outgoing_queue (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    chat_id VARCHAR(100) NOT NULL,
    text TEXT,
    media_payload JSONB,
    options JSONB,
    metadata JSONB,
    status VARCHAR(30) DEFAULT 'pending',
    retry_count INT DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_assets (
    hash VARCHAR(128) PRIMARY KEY,
    url TEXT NOT NULL,
    type VARCHAR(50) NOT NULL,
    filename VARCHAR(255),
    is_protected INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- ==============================================================================
-- 4. TEMPLATES, CAROUSELS & CAMPAIGNS
-- ==============================================================================

CREATE TABLE IF NOT EXISTS templates (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    title VARCHAR(150) NOT NULL,
    content TEXT NOT NULL,
    category VARCHAR(100) DEFAULT 'General',
    media_path TEXT,
    media_type VARCHAR(50),
    usage_count INT DEFAULT 0,
    is_pinned INT DEFAULT 0,
    buttons JSONB,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS template_analytics (
    id SERIAL PRIMARY KEY,
    template_id INT REFERENCES templates(id) ON DELETE CASCADE,
    message_id INT REFERENCES messages(id) ON DELETE SET NULL,
    whatsapp_id VARCHAR(100) UNIQUE,
    status VARCHAR(30) DEFAULT 'sent',
    responded INT DEFAULT 0,
    timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS carousel_templates (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    title VARCHAR(150) NOT NULL,
    category VARCHAR(100) DEFAULT 'Carousel',
    cards JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS active_carousels (
    message_id VARCHAR(100) PRIMARY KEY,
    chat_id VARCHAR(100) NOT NULL,
    current_index INT DEFAULT 0,
    template_id INT REFERENCES carousel_templates(id) ON DELETE CASCADE,
    last_updated TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS campaigns (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    message TEXT NOT NULL,
    type VARCHAR(30) NOT NULL DEFAULT 'instant' CHECK (type IN ('instant', 'scheduled', 'ai')),
    target_type VARCHAR(30) NOT NULL CHECK (target_type IN ('contact', 'group')),
    target_id VARCHAR(100) NOT NULL,
    target_name VARCHAR(150),
    scheduled_at TIMESTAMPTZ,
    status VARCHAR(30) DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'paused')),
    sent_count INT DEFAULT 0,
    fail_count INT DEFAULT 0,
    total_recipients INT DEFAULT 0,
    template_id INT REFERENCES templates(id) ON DELETE SET NULL,
    paused_at TIMESTAMPTZ,
    is_adjusted INT DEFAULT 0,
    original_scheduled_at TIMESTAMPTZ,
    delay_min INT DEFAULT 2000,
    delay_max INT DEFAULT 5000,
    delaymin INT DEFAULT 2000,
    delaymax INT DEFAULT 5000,
    execution_windows JSONB DEFAULT '[]'::jsonb,
    respect_execution_windows INT DEFAULT 1,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS active_executions (
    id VARCHAR(150) PRIMARY KEY,
    type VARCHAR(30),
    current_index INT DEFAULT 0,
    total_count INT DEFAULT 0,
    status VARCHAR(30) DEFAULT 'running',
    target_data JSONB,
    payload JSONB,
    respect_execution_windows INT DEFAULT 1,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- ==============================================================================
-- 5. AI ENGINE, KNOWLEDGE BASE & INTENTS
-- ==============================================================================

CREATE TABLE IF NOT EXISTS ai_api_configs (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(100),
    provider VARCHAR(50) DEFAULT 'google',
    api_key TEXT NOT NULL,
    model VARCHAR(100) DEFAULT 'gemini-2.5-flash-lite',
    status VARCHAR(30) DEFAULT 'active',
    is_primary INT DEFAULT 0,
    usage_count INT DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_logs (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    customer_number VARCHAR(50),
    user_query TEXT,
    ai_response TEXT,
    context_used TEXT,
    confidence_score REAL,
    is_handover INT DEFAULT 0,
    intel JSONB,
    api_config_id INT REFERENCES ai_api_configs(id) ON DELETE SET NULL,
    purpose VARCHAR(100),
    input_tokens INT,
    output_tokens INT,
    total_tokens INT,
    cost NUMERIC(10, 6),
    latency INT,
    detected_intent VARCHAR(100) DEFAULT 'GENERAL',
    tokens_saved INT DEFAULT 0,
    timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_response_cache (
    id SERIAL PRIMARY KEY,
    query_hash VARCHAR(128) UNIQUE,
    pure_query TEXT,
    product_id INT,
    response_text TEXT,
    vector TEXT,
    metadata JSONB,
    intent_key VARCHAR(100),
    tenant_id VARCHAR(100),
    catalog_version_hash VARCHAR(100),
    is_golden INT DEFAULT 0,
    hit_count INT DEFAULT 1,
    expires_at TIMESTAMPTZ,
    timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_failsafe_queue (
    id SERIAL PRIMARY KEY,
    customer_number VARCHAR(50) NOT NULL,
    original_query TEXT,
    payload JSONB,
    status VARCHAR(30) DEFAULT 'pending',
    retry_count INT DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_generation_queue (
    id SERIAL PRIMARY KEY,
    chat_id VARCHAR(100) NOT NULL,
    user_message TEXT,
    payload JSONB,
    status VARCHAR(30) DEFAULT 'pending',
    retry_count INT DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS business_profiles (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    company_name VARCHAR(150),
    about_text TEXT,
    contact_email VARCHAR(150),
    contact_phone VARCHAR(50),
    address TEXT,
    delivery_charge_inside VARCHAR(50),
    delivery_charge_outside VARCHAR(50),
    delivery_timeframe VARCHAR(100),
    payment_methods TEXT,
    social_links TEXT,
    return_policy TEXT,
    refund_policy TEXT,
    shipping_policy TEXT,
    exchange_policy TEXT,
    operating_hours TEXT,
    main_website_url TEXT,
    ai_auto_reply_enabled VARCHAR(10) DEFAULT 'false',
    embedding TEXT,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS knowledge_documents (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    title VARCHAR(200) NOT NULL,
    content TEXT NOT NULL,
    type VARCHAR(50) DEFAULT 'faq',
    embedding TEXT,
    is_pinned INT DEFAULT 0,
    pinned_item_id INT,
    response_style VARCHAR(50) DEFAULT 'conversational',
    expiry_date VARCHAR(50),
    media_url TEXT,
    media_type VARCHAR(50),
    usage_count INT DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    action_tag VARCHAR(100),
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS knowledge_pins (
    id SERIAL PRIMARY KEY,
    knowledge_id INT REFERENCES knowledge_documents(id) ON DELETE CASCADE,
    item_id INT,
    item_type VARCHAR(50)
);

CREATE TABLE IF NOT EXISTS intelligent_intents (
    id SERIAL PRIMARY KEY,
    intent_tag VARCHAR(100) NOT NULL UNIQUE,
    media_url TEXT NOT NULL,
    media_type VARCHAR(50) DEFAULT 'image',
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS bot_rules (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    keyword VARCHAR(150) NOT NULL,
    match_type VARCHAR(50) NOT NULL,
    response_text TEXT NOT NULL,
    is_active INT DEFAULT 1,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- ==============================================================================
-- 6. CATALOG, INVENTORY, ORDERS & COMMERCE
-- ==============================================================================

CREATE TABLE IF NOT EXISTS product_categories (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    shipping_inside VARCHAR(50),
    shipping_outside VARCHAR(50),
    special_policy TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_category_tenant_name UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS intelligent_product_catalog (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    sku VARCHAR(100),
    price VARCHAR(50),
    regular_price VARCHAR(50),
    sale_price VARCHAR(50),
    description TEXT,
    full_description TEXT,
    image_url TEXT,
    product_url TEXT,
    variants JSONB DEFAULT '[]'::jsonb,
    source VARCHAR(50) DEFAULT 'manual',
    manual_override INT DEFAULT 0,
    vector_id VARCHAR(100),
    embedding TEXT,
    technical_attributes JSONB DEFAULT '{}'::jsonb,
    canonical_url TEXT,
    category_id INT REFERENCES product_categories(id) ON DELETE SET NULL,
    stock_status INT DEFAULT 1,
    stock_quantity INT DEFAULT 0,
    purchase_price NUMERIC(15, 2) DEFAULT 0.00,
    landed_cost NUMERIC(15, 2) DEFAULT 0.00,
    ai_attributes JSONB DEFAULT '{}'::jsonb,
    ai_summary TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stock_procurements (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    product_id INT REFERENCES intelligent_product_catalog(id) ON DELETE CASCADE,
    variant_name VARCHAR(150),
    quantity INT,
    purchase_price NUMERIC(15, 2),
    supplier VARCHAR(150),
    landed_cost NUMERIC(15, 2) DEFAULT 0.00,
    batch_id VARCHAR(100),
    purchase_date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS suppliers (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    phone VARCHAR(50),
    address TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_supplier_tenant_name UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS supplier_ledger (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    supplier_id INT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    type VARCHAR(30) NOT NULL CHECK (type IN ('purchase', 'payment')),
    amount NUMERIC(15, 2) NOT NULL,
    reference_id VARCHAR(100),
    note TEXT,
    date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS expenses (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    category VARCHAR(100),
    amount NUMERIC(15, 2) NOT NULL,
    description TEXT,
    reference_id VARCHAR(100),
    type VARCHAR(50) DEFAULT 'indirect',
    paid_by VARCHAR(100) DEFAULT 'admin',
    expense_date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    customer_number VARCHAR(50) NOT NULL,
    status VARCHAR(30) DEFAULT 'pending',
    total_amount VARCHAR(50),
    items JSONB DEFAULT '[]'::jsonb,
    tracking_id VARCHAR(100),
    scheduled_delivery TIMESTAMPTZ,
    payment_status VARCHAR(30) DEFAULT 'pending',
    amount_paid NUMERIC(15, 2) DEFAULT 0.00,
    delivery_charge NUMERIC(15, 2) DEFAULT 0.00,
    discount NUMERIC(15, 2) DEFAULT 0.00,
    order_notes TEXT,
    shipping_address TEXT,
    original_items JSONB,
    due_added NUMERIC(15, 2) DEFAULT 0.00,
    human_verified INT DEFAULT 0,
    shipping_phone VARCHAR(50),
    is_debt_transferred INT DEFAULT 0,
    debt_source_order_id INT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_payments (
    id SERIAL PRIMARY KEY,
    order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    amount NUMERIC(15, 2) NOT NULL,
    payment_date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    method VARCHAR(50) DEFAULT 'cash',
    notes TEXT
);

CREATE TABLE IF NOT EXISTS order_logs (
    id SERIAL PRIMARY KEY,
    order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    action VARCHAR(50) NOT NULL,
    from_status VARCHAR(50),
    to_status VARCHAR(50),
    note TEXT,
    timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS crawler_frontier (
    id SERIAL PRIMARY KEY,
    process_id VARCHAR(100),
    url_hash VARCHAR(128),
    url TEXT,
    status VARCHAR(30) DEFAULT 'pending',
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS app_settings (
    key VARCHAR(100) PRIMARY KEY,
    value TEXT NOT NULL
);

-- ==============================================================================
-- 7. PERFORMANCE INDEXES
-- ==============================================================================

CREATE INDEX IF NOT EXISTS idx_customers_number ON customers(number);
CREATE INDEX IF NOT EXISTS idx_customers_tenant ON customers(tenant_id);
CREATE INDEX IF NOT EXISTS idx_messages_number ON messages(number);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_number);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_catalog_sku ON intelligent_product_catalog(sku);
CREATE INDEX IF NOT EXISTS idx_catalog_category ON intelligent_product_catalog(category_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at);

-- ==============================================================================
-- 8. DEFAULT SEEDING (DEFAULT TENANT FOR INITIAL STANDALONE USE)
-- ==============================================================================

INSERT INTO tenants (id, business_name, slug, industry, plan_tier, status, monthly_msg_limit)
VALUES (
    '00000000-0000-0000-0000-000000000001',
    'Fish Business (Primary)',
    'fish-primary',
    'fish_business',
    'enterprise',
    'active',
    50000
) ON CONFLICT (id) DO NOTHING;

