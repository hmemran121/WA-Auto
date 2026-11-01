/* TABLE: active_carousels */
CREATE TABLE active_carousels (
      message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      current_index INTEGER DEFAULT 0,
      template_id INTEGER,
      last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (template_id) REFERENCES carousel_templates(id) ON DELETE CASCADE
    );

/* TABLE: active_executions */
CREATE TABLE active_executions (
      id TEXT PRIMARY KEY, -- campaignId or processId
      type TEXT, -- 'instant' or 'scheduled'
      current_index INTEGER DEFAULT 0,
      total_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'running', -- 'running', 'paused'
      target_data TEXT, -- JSON array of targets
      payload TEXT, -- JSON for message, attachments, etc.
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , respect_execution_windows INTEGER DEFAULT 1);

/* TABLE: ai_api_configs */
CREATE TABLE ai_api_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      provider TEXT DEFAULT 'google',
      api_key TEXT NOT NULL,
      model TEXT DEFAULT 'gemini-2.5-flash-lite',
      status TEXT DEFAULT 'active',
      is_primary INTEGER DEFAULT 0,
      usage_count INTEGER DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: ai_failsafe_queue */
CREATE TABLE ai_failsafe_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_number TEXT NOT NULL,
      original_query TEXT,
      payload TEXT, -- JSON blob of generation context
      status TEXT DEFAULT 'pending', -- pending, processing, completed, failed
      retry_count INTEGER DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: ai_generation_queue */
CREATE TABLE ai_generation_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_message TEXT,
        payload TEXT, -- JSON string containing context, history, profile, etc.
        status TEXT DEFAULT 'pending', -- pending, processing, failed, completed
        retry_count INTEGER DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: ai_logs */
CREATE TABLE ai_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_number TEXT,
      user_query TEXT,
      ai_response TEXT,
      context_used TEXT,
      confidence_score REAL,
      is_handover INTEGER DEFAULT 0,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , intel TEXT, api_config_id INTEGER, purpose TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost REAL, latency INTEGER, detected_intent TEXT DEFAULT 'GENERAL', tokens_saved INTEGER DEFAULT 0);

/* TABLE: ai_response_cache */
CREATE TABLE ai_response_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query_hash TEXT UNIQUE,
      pure_query TEXT,
      product_id INTEGER,
      response_text TEXT,
      vector TEXT,
      metadata TEXT,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP
    , intent_key TEXT, tenant_id TEXT, catalog_version_hash TEXT, is_golden INTEGER DEFAULT 0, hit_count INTEGER DEFAULT 1);

/* TABLE: app_settings */
CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

/* TABLE: bot_rules */
CREATE TABLE bot_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      keyword TEXT NOT NULL,
      match_type TEXT NOT NULL,
      response_text TEXT NOT NULL,
      is_active INTEGER DEFAULT 1
    );

/* TABLE: business_profiles */
CREATE TABLE business_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT,
      about_text TEXT,
      contact_email TEXT,
      contact_phone TEXT,
      address TEXT,
      delivery_charge_inside TEXT,
      delivery_charge_outside TEXT,
      delivery_timeframe TEXT,
      payment_methods TEXT,
      social_links TEXT,
      return_policy TEXT,
      refund_policy TEXT,
      shipping_policy TEXT,
      exchange_policy TEXT,
      operating_hours TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , main_website_url TEXT, ai_auto_reply_enabled TEXT DEFAULT 'false', embedding TEXT);

/* TABLE: campaigns */
CREATE TABLE campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'instant' CHECK(type IN ('instant', 'scheduled', 'ai')),
      target_type TEXT NOT NULL CHECK(target_type IN ('contact', 'group')),
      target_id TEXT NOT NULL,
      target_name TEXT,
      scheduled_at TEXT, -- Nullable for instant campaigns
      status TEXT DEFAULT 'pending'
        CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'paused')),
      sent_count INTEGER DEFAULT 0,
      fail_count INTEGER DEFAULT 0,
      total_recipients INTEGER DEFAULT 0,
      template_id INTEGER REFERENCES templates(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      paused_at TEXT,
      is_adjusted INTEGER DEFAULT 0,
      original_scheduled_at TEXT,
      delayMin INTEGER,
      delayMax INTEGER,
      execution_windows TEXT DEFAULT '[]',
      respect_execution_windows INTEGER DEFAULT 1
    );

/* TABLE: carousel_templates */
CREATE TABLE carousel_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT DEFAULT 'Carousel',
      cards TEXT NOT NULL, -- JSON String of cards array
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: contact_groups */
CREATE TABLE contact_groups (
      contact_id INTEGER,
      group_id INTEGER,
      PRIMARY KEY (contact_id, group_id),
      FOREIGN KEY (contact_id) REFERENCES customers(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
    );

/* TABLE: crawler_frontier */
CREATE TABLE crawler_frontier(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        process_id TEXT,
        url_hash TEXT,
        url TEXT,
        status TEXT DEFAULT 'pending', -- pending, visited, failed
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: customers */
CREATE TABLE customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      number TEXT UNIQUE
    , tags TEXT DEFAULT "[]", engagement_score INTEGER DEFAULT 0, email TEXT, address TEXT, city TEXT, company_name TEXT, last_purchase TEXT, ai_paused INTEGER DEFAULT 0, handover_requested INTEGER DEFAULT 0, lifecycle_stage TEXT DEFAULT 'lead', lifetime_value REAL DEFAULT 0, sentiment_score INTEGER DEFAULT 100, funnel_notes TEXT, ai_memory_summary TEXT, last_summary_at TIMESTAMP, interest_score INTEGER DEFAULT 0, price_sensitivity_score INTEGER DEFAULT 0, loyalty_score INTEGER DEFAULT 0, previous_due REAL DEFAULT 0, saved_addresses TEXT DEFAULT '[]');

/* TABLE: expenses */
CREATE TABLE expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT,
        amount REAL,
        description TEXT,
        expense_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , reference_id TEXT, type TEXT DEFAULT 'indirect', paid_by TEXT DEFAULT 'admin');

/* TABLE: groups */
CREATE TABLE groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT
    );

/* TABLE: intelligent_intents */
CREATE TABLE intelligent_intents(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        intent_tag TEXT NOT NULL UNIQUE,
        media_url TEXT NOT NULL,
        media_type TEXT DEFAULT 'image',
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: intelligent_product_catalog */
CREATE TABLE intelligent_product_catalog(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        sku TEXT,
        price TEXT,
        regular_price TEXT,
        sale_price TEXT,
        description TEXT,
        full_description TEXT,
        image_url TEXT,
        product_url TEXT,
        variants TEXT,
        source TEXT DEFAULT 'scraper',
        manual_override INTEGER DEFAULT 0,
        vector_id TEXT,
        embedding TEXT,
        technical_attributes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , canonical_url TEXT, category_id INTEGER, stock_status INTEGER DEFAULT 1, stock_quantity INTEGER DEFAULT 0, purchase_price REAL DEFAULT 0, landed_cost REAL DEFAULT 0, ai_attributes TEXT DEFAULT '{}', ai_summary TEXT DEFAULT '');

/* TABLE: knowledge_documents */
CREATE TABLE knowledge_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      type TEXT DEFAULT 'faq',
      embedding TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , is_pinned INTEGER DEFAULT 0, pinned_item_id INTEGER, response_style TEXT DEFAULT 'conversational', expiry_date TEXT, media_url TEXT, media_type TEXT, usage_count INTEGER DEFAULT 0, last_used_at TIMESTAMP, action_tag TEXT);

/* TABLE: knowledge_pins */
CREATE TABLE knowledge_pins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      knowledge_id INTEGER,
      item_id INTEGER,
      item_type TEXT, -- 'product' or 'category'
      FOREIGN KEY (knowledge_id) REFERENCES knowledge_documents(id) ON DELETE CASCADE
    );

/* TABLE: media_assets */
CREATE TABLE media_assets (
      hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      type TEXT NOT NULL,
      filename TEXT,
      is_protected INTEGER DEFAULT 0, -- Protected templates won't have their assets deleted
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: messages */
CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT,
      text TEXT,
      timestamp TEXT,
      status TEXT
    , type TEXT DEFAULT 'sent', whatsapp_id TEXT, media_path TEXT, media_type TEXT, reaction TEXT, quoted_msg_body TEXT, metadata TEXT, campaign_id INTEGER);

/* TABLE: order_logs */
CREATE TABLE order_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      action TEXT NOT NULL, -- 'status_change', 'payment', 'merge', 'restoration'
      from_status TEXT,
      to_status TEXT,
      note TEXT,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

/* TABLE: order_payments */
CREATE TABLE order_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      payment_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      method TEXT DEFAULT 'cash',
      notes TEXT,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

/* TABLE: orders */
CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_number TEXT NOT NULL,
      status TEXT DEFAULT 'pending', -- pending, processed, shipped, delivered, cancelled
      total_amount TEXT,
      items TEXT, -- JSON array of items
      tracking_id TEXT,
      scheduled_delivery TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, payment_status TEXT DEFAULT 'pending', amount_paid REAL DEFAULT 0, delivery_charge REAL DEFAULT 0, discount REAL DEFAULT 0, order_notes TEXT, shipping_address TEXT, original_items TEXT, due_added REAL DEFAULT 0, human_verified INTEGER DEFAULT 0, shipping_phone TEXT, is_debt_transferred INTEGER DEFAULT 0, debt_source_order_id INTEGER,
      FOREIGN KEY (customer_number) REFERENCES customers(number)
    );

/* TABLE: outgoing_queue */
CREATE TABLE outgoing_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        text TEXT,
        media_payload TEXT, -- JSON string for path, type, attachments
        options TEXT, -- JSON string for send-options
        metadata TEXT, -- JSON string for internal tracking
        status TEXT DEFAULT 'pending', -- pending, sending, sent, failed
        retry_count INTEGER DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: product_categories */
CREATE TABLE product_categories(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        shipping_inside TEXT,
        shipping_outside TEXT,
        special_policy TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: stock_procurements */
CREATE TABLE stock_procurements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER,
        variant_name TEXT,
        quantity INTEGER,
        purchase_price REAL,
        supplier TEXT,
        purchase_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, landed_cost REAL DEFAULT 0, batch_id TEXT,
        FOREIGN KEY (product_id) REFERENCES intelligent_product_catalog(id)
    );

/* TABLE: supplier_ledger */
CREATE TABLE supplier_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER,
        type TEXT NOT NULL, -- 'purchase', 'payment'
        amount REAL NOT NULL,
        reference_id TEXT, -- batch_id or manual payment ref
        note TEXT,
        date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE CASCADE
    );

/* TABLE: suppliers */
CREATE TABLE suppliers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        phone TEXT,
        address TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

/* TABLE: template_analytics */
CREATE TABLE template_analytics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template_id INTEGER,
      message_id INTEGER,
      whatsapp_id TEXT UNIQUE,
      status TEXT DEFAULT 'sent',
      responded INTEGER DEFAULT 0,
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (template_id) REFERENCES templates(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL
    );

/* TABLE: templates */
CREATE TABLE templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT DEFAULT 'General',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    , media_path TEXT, media_type TEXT, usage_count INTEGER DEFAULT 0, is_pinned INTEGER DEFAULT 0, buttons TEXT);

/* TABLE: whatsapp_accounts */
CREATE TABLE whatsapp_accounts(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        wid TEXT UNIQUE,
        number TEXT,
        name TEXT,
        platform TEXT,
        last_active TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
