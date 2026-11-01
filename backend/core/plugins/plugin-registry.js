/**
 * ==============================================================================
 * Enterprise Plugin Registry (EAIOS Production Standard)
 * Official Plugin Catalog & Metadata Schema for WA-Auto SaaS Multi-tenancy
 * ==============================================================================
 */

const SYSTEM_PLUGINS = [
    {
        id: 'fish-business',
        name: 'Fish Market Pro',
        tagline: 'Wholesale & Retail Fish Commerce, Cutting Loss Engine & Spintax Broadcaster',
        description: 'Complete vertical command center for wholesale and retail seafood merchants. Features dynamic live fish inventory, 5-tier dressing loss & cutting calculator (whole, gutted, steaks, fillet), WhatsApp daily rate broadcaster with Anti-Ban Spintax, and unified Customer Due Ledger.',
        category: 'Specialized Verticals',
        icon: 'Fish',
        version: '1.0.0',
        author: 'WA-Auto Enterprise',
        isCore: false,
        status: 'available', // available to activate
        badge: 'PRO',
        menuItem: {
            id: 'fish-business',
            path: 'fish-market',
            label: 'Fish Market',
            icon: 'Fish',
            badge: 'OMS'
        },
        tags: ['Fish', 'Seafood', 'Cutting Loss', 'Spintax', 'Daily Rates', 'Due Ledger'],
        features: [
            'Live Dynamic Catalog with Whole / Cutting Stock sync',
            'Automated 0% - 35% Dressing Loss & Packaging Net Calculation',
            'WhatsApp Anti-ban Daily Rate Broadcast Template generator',
            'Customer Due Ledger with one-click payment recovery reminder'
        ],
        pricing: {
            tier: 'Pro',
            model: 'Included in Pro Plan'
        }
    },
    {
        id: 'apparel-matrix',
        name: 'Fashion & Apparel Matrix',
        tagline: 'Multi-Size Grids, Color Swatch Matrix & SKU Inventory Synchronizer',
        description: 'Engineered for fashion boutiques, footwear brands, and garment wholesalers. Dynamically handles multi-dimensional size/color grids, barcode SKU generation, seasonal catalog broadcasts, and WhatsApp order reservation.',
        category: 'Retail & Commerce',
        icon: 'Shirt',
        version: '0.9.0-beta',
        author: 'WA-Auto Enterprise',
        isCore: false,
        status: 'coming_soon',
        badge: 'BETA',
        menuItem: {
            id: 'apparel-matrix',
            path: 'apparel-matrix',
            label: 'Apparel Matrix',
            icon: 'Shirt',
            badge: 'GRID'
        },
        tags: ['Fashion', 'Clothing', 'Variants', 'Size Grid', 'Color Swatches', 'SKU'],
        features: [
            'Dynamic Size x Color Variant Matrix (S, M, L, XL / Colors)',
            'Low-stock alerts per SKU with WhatsApp merchant notifications',
            'Lookbook & seasonal collection automated photo carousel broadcaster'
        ],
        pricing: {
            tier: 'Enterprise',
            model: 'Add-on ($15/mo)'
        }
    },
    {
        id: 'pharmacy-care',
        name: 'PharmaCare & Batch Expiry',
        tagline: 'Medicine Expiry Tracker, Batch OMS & Automated Patient Refill Reminders',
        description: 'Comprehensive vertical solution for retail pharmacies, medicine distributors, and diagnostic clinics. Tracks batch numbers, shelf expiration countdowns, and triggers timely WhatsApp refill reminders for chronic patient prescriptions.',
        category: 'Healthcare & Pharmacy',
        icon: 'Pill',
        version: '0.8.5-beta',
        author: 'WA-Auto Enterprise',
        isCore: false,
        status: 'coming_soon',
        badge: 'ENTERPRISE',
        menuItem: {
            id: 'pharmacy-care',
            path: 'pharmacy-care',
            label: 'PharmaCare',
            icon: 'Pill',
            badge: 'RX'
        },
        tags: ['Healthcare', 'Pharmacy', 'Medicine', 'Batch Expiry', 'Prescription', 'Refills'],
        features: [
            'Batch-level inventory tracking with 30/60/90-day expiry radar',
            'Automated WhatsApp prescription refill ping based on dosage days',
            'Generic name substitute finder during customer chat'
        ],
        pricing: {
            tier: 'Enterprise',
            model: 'Add-on ($20/mo)'
        }
    },
    {
        id: 'kitchen-bot',
        name: 'Cloud Kitchen & Table Bot',
        tagline: 'QR Table Ordering, Live Food Prep Tracker & Kitchen Display Dispatch',
        description: 'Complete restaurant and cloud kitchen extension. Empowers dining establishments to accept WhatsApp table orders, broadcast daily lunch/dinner specials, update patrons on cooking status, and coordinate rider deliveries.',
        category: 'Food & Beverage',
        icon: 'UtensilsCrossed',
        version: '0.8.0-beta',
        author: 'WA-Auto Enterprise',
        isCore: false,
        status: 'coming_soon',
        badge: 'PRO',
        menuItem: {
            id: 'kitchen-bot',
            path: 'kitchen-bot',
            label: 'Cloud Kitchen',
            icon: 'UtensilsCrossed',
            badge: 'BOT'
        },
        tags: ['Restaurant', 'Food', 'QR Ordering', 'Kitchen Display', 'Delivery'],
        features: [
            'Interactive WhatsApp Menu card with instant add-to-cart',
            'Live kitchen order dispatch with preparation milestone alerts',
            'Automated customer feedback collection & loyalty point rewards'
        ],
        pricing: {
            tier: 'Pro',
            model: 'Included in Pro Plan'
        }
    },
    {
        id: 'realty-crm',
        name: 'Real Estate LeadFlow CRM',
        tagline: 'Property Catalog, WhatsApp Site Visit Booking & Drip Nurturing',
        description: 'Purpose-built for real estate brokers, developers, and asset managers. Broadcasts verified property listings, captures buyer budget criteria, schedules property viewings, and manages client follow-up sequences automatically.',
        category: 'Real Estate & Assets',
        icon: 'Building2',
        version: '0.7.5-beta',
        author: 'WA-Auto Enterprise',
        isCore: false,
        status: 'coming_soon',
        badge: 'ENTERPRISE',
        menuItem: {
            id: 'realty-crm',
            path: 'realty-crm',
            label: 'LeadFlow CRM',
            icon: 'Building2',
            badge: 'LEADS'
        },
        tags: ['Real Estate', 'Properties', 'Site Visits', 'Brochures', 'Leads'],
        features: [
            'Automated PDF brochure & virtual video tour delivery via WhatsApp',
            'Site visit calendar synchronization with automatic customer reminders',
            'Buyer lead scoring and automated pipeline progression'
        ],
        pricing: {
            tier: 'Enterprise',
            model: 'Add-on ($25/mo)'
        }
    }
];

module.exports = {
    SYSTEM_PLUGINS
};

