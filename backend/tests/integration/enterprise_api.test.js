const request = require('supertest');
const app = require('../../server');

describe('EAIOS Enterprise API & Domain End-to-End Tests', () => {
    let superAdminToken = '';
    let refreshToken = '';

    describe('1. Global Authentication Protocol (/api/v1/auth)', () => {
        it('should reject login with invalid credentials', async () => {
            const res = await request(app)
                .post('/api/v1/auth/login')
                .send({
                    email: 'admin@fishbusiness.com',
                    password: 'WrongPassword123!'
                });

            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
            expect(res.body.error).toBe('Invalid email or password');
        });

        it('should login successfully as SuperAdmin with seeded credentials', async () => {
            const res = await request(app)
                .post('/api/v1/auth/login')
                .send({
                    email: 'admin@fishbusiness.com',
                    password: 'Admin@123456'
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data).toBeDefined();
            expect(res.body.data.tokens).toBeDefined();
            expect(res.body.data.tokens.accessToken).toBeDefined();
            expect(res.body.data.tokens.refreshToken).toBeDefined();
            expect(res.body.data.user.role).toBe('superadmin');
            expect(res.body.data.user.email).toBe('admin@fishbusiness.com');

            superAdminToken = res.body.data.tokens.accessToken;
            refreshToken = res.body.data.tokens.refreshToken;
        });

        it('should verify session and return current user via /me', async () => {
            const res = await request(app)
                .get('/api/v1/auth/me')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.user.role).toBe('superadmin');
            expect(res.body.data.user.name).toBe('Platform SuperAdmin');
        });

        it('should refresh access token using valid refresh token', async () => {
            const res = await request(app)
                .post('/api/v1/auth/refresh')
                .send({ refreshToken });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.tokens.accessToken).toBeDefined();
        });
    });

    describe('2. SuperAdmin Control Plane (/api/v1/admin)', () => {
        it('should deny access to telemetry without token', async () => {
            const res = await request(app).get('/api/v1/admin/telemetry');
            expect(res.status).toBe(401);
        });

        it('should return live telemetry data for SuperAdmin', async () => {
            const res = await request(app)
                .get('/api/v1/admin/telemetry')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.telemetry).toBeDefined();
            expect(res.body.data.telemetry.memory).toBeDefined();
            expect(res.body.data.telemetry.totalTenants).toBeGreaterThanOrEqual(1);
            expect(res.body.data.telemetry.totalUsers).toBeGreaterThanOrEqual(1);
        });

        it('should list all tenants in the system', async () => {
            const res = await request(app)
                .get('/api/v1/admin/tenants')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data.tenants)).toBe(true);
            expect(res.body.data.tenants.length).toBeGreaterThanOrEqual(1);
            expect(res.body.data.tenants[0].business_name).toBeDefined();
        });
    });

    describe('3. Fish Business Domain Engine (/api/v1/fish)', () => {
        it('should calculate fish order with dressing loss and packaging', async () => {
            const res = await request(app)
                .post('/api/v1/fish/calculate')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({
                    grossWeightKg: 10,
                    pricePerKg: 1500,
                    cutStyle: 'steaks',
                    iceBoxFee: 120,
                    deliveryCharge: 150
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.grossWeightKg).toBe(10);
            // 15% dressing loss on 10kg = 8.5kg net
            expect(res.body.data.estimatedNetWeightKg).toBe(8.5);
            expect(res.body.data.fishSubtotal).toBe(15000);
            expect(res.body.data.iceBoxFee).toBe(120);
            expect(res.body.data.deliveryCharge).toBe(150);
            expect(res.body.data.totalAmount).toBe(15270);
        });

        it('should generate anti-ban daily rate broadcast template', async () => {
            const res = await request(app)
                .post('/api/v1/fish/rate-sheet/generate')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({
                    items: [
                        { name: 'পদ্মার তাজা ইলিশ (১ কেজি+)', size: '১-১.২ কেজি', wholesaleRate: 1500, retailRate: 1650 },
                        { name: 'মেঘনার রূপচাঁদা', size: 'বড় সাইজ', wholesaleRate: 850, retailRate: 950 }
                    ]
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.template).toContain('পদ্মার তাজা ইলিশ (১ কেজি+)');
            expect(res.body.data.template).toContain('1650');
            expect(res.body.data.template).toContain('{'); // Spintax marker
        });

        it('should fetch due ledger for customers', async () => {
            const res = await request(app)
                .get('/api/v1/fish/dues')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data.customers)).toBe(true);
        });

        it('should fetch live fish products from intelligent_product_catalog', async () => {
            const res = await request(app)
                .get('/api/v1/fish/catalog')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data.catalog)).toBe(true);
            expect(res.body.data.catalog.length).toBeGreaterThanOrEqual(1);
        });

        it('should calculate adaptive hybrid order with cutting and non-cutting items', async () => {
            const res = await request(app)
                .post('/api/v1/fish/calculate-hybrid')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({
                    items: [
                        { name: 'আস্ত ইলিশ', grossWeightKg: 2, pricePerKg: 1600, cutStyle: 'whole', pricingBasis: 'gross' },
                        { name: 'রুই মাছ', grossWeightKg: 4, pricePerKg: 400, cutStyle: 'steaks', pricingBasis: 'gross' }
                    ],
                    packagingCharge: 120,
                    deliveryCharge: 100,
                    discount: 50,
                    previousDue: 500,
                    amountPaid: 2000
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            const calc = res.body.data.calculation;
            expect(calc.items.length).toBe(2);
            // Item 1: whole fish -> 2 * 1600 = 3200
            expect(calc.items[0].itemTotal).toBe(3200);
            // Item 2: steaks (15% loss -> 3.4kg net, but billed by gross) -> 4 * 400 = 1600
            expect(calc.items[1].estimatedNetWeightKg).toBe(3.4);
            expect(calc.items[1].itemTotal).toBe(1600);
            expect(calc.subtotal).toBe(4800);
            // Grand Total: 4800 + 120 + 100 + 500 - 50 = 5470
            expect(calc.grandTotal).toBe(5470);
            // Remaining balance: 5470 - 2000 = 3470
            expect(calc.netBalance).toBe(3470);
        });

        it('should save rate sheet into templates table for campaign scheduling', async () => {
            const res = await request(app)
                .post('/api/v1/fish/rate-sheet/save-template')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({
                    title: 'আজকের নদীর মাছের দরপত্র',
                    content: '{আসসালামু আলাইকুম|সুপ্রিয় ক্রেতা}, আজকের তাজা মাছের দর: রুই ৩৮০, ইলিশ ১৬০০।'
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.template.id).toBeDefined();
            expect(res.body.data.template.title).toBe('আজকের নদীর মাছের দরপত্র');
        });

        it('should search existing customers for autocomplete', async () => {
            const res = await request(app)
                .get('/api/v1/fish/customers/search?q=017')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data.customers)).toBe(true);
        });

        it('should create real OMS order with hybrid fish metadata and update customer due', async () => {
            const res = await request(app)
                .post('/api/v1/fish/orders/create')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({
                    customerNumber: '8801799887766',
                    customerName: 'হাসান মাহমুদ',
                    shippingAddress: 'মিরপুর-১০, ঢাকা',
                    items: [
                        { name: 'পদ্মার চিতল মাছ', grossWeightKg: 3, pricePerKg: 900, cutStyle: 'steaks', showCuttingOnMemo: true }
                    ],
                    packagingCharge: 120,
                    deliveryCharge: 100,
                    discount: 0,
                    amountPaid: 1000,
                    orderNotes: 'চাকা পাতলা করে কাটবেন'
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.order.id).toBeDefined();
            expect(res.body.data.memoText).toContain('হাসান মাহমুদ');
            expect(res.body.data.memoText).toContain('পদ্মার চিতল মাছ');
            expect(res.body.data.calculation.grandTotal).toBe(2920); // 2700 + 120 + 100
            expect(res.body.data.calculation.netBalance).toBe(1920); // 2920 - 1000
        });
    });

    describe('4. Modular Plugin & Extension Architecture (/api/v1/plugins)', () => {
        it('should list all available plugins with tenant activation status', async () => {
            const res = await request(app)
                .get('/api/v1/plugins')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.plugins.length).toBeGreaterThanOrEqual(5);

            const fishPlugin = res.body.plugins.find(p => p.id === 'fish-business');
            expect(fishPlugin).toBeDefined();
            expect(fishPlugin.name).toBe('Fish Market Pro');
            expect(fishPlugin.isEnabled).toBe(true);
        });

        it('should return only active plugins with menu items for client navigation', async () => {
            const res = await request(app)
                .get('/api/v1/plugins/active')
                .set('Authorization', `Bearer ${superAdminToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.activePlugins)).toBe(true);

            const fish = res.body.activePlugins.find(p => p.id === 'fish-business');
            expect(fish).toBeDefined();
            expect(fish.menuItem).toBeDefined();
            expect(fish.menuItem.label).toBe('Fish Market');
        });

        it('should toggle plugin status (disable and re-enable) smoothly', async () => {
            // 1. Disable fish-business
            const disableRes = await request(app)
                .post('/api/v1/plugins/fish-business/toggle')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({ isEnabled: false });

            expect(disableRes.status).toBe(200);
            expect(disableRes.body.success).toBe(true);
            expect(disableRes.body.isEnabled).toBe(false);

            // 2. Verify active plugins list no longer has fish-business
            const activeRes = await request(app)
                .get('/api/v1/plugins/active')
                .set('Authorization', `Bearer ${superAdminToken}`);
            expect(activeRes.body.activePlugins.some(p => p.id === 'fish-business')).toBe(false);

            // 3. Re-enable fish-business for test suite continuity
            const enableRes = await request(app)
                .post('/api/v1/plugins/fish-business/toggle')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({ isEnabled: true });

            expect(enableRes.status).toBe(200);
            expect(enableRes.body.success).toBe(true);
            expect(enableRes.body.isEnabled).toBe(true);
        });

        it('should reject invalid toggle payload', async () => {
            const res = await request(app)
                .post('/api/v1/plugins/fish-business/toggle')
                .set('Authorization', `Bearer ${superAdminToken}`)
                .send({ isEnabled: 'invalid_boolean' });

            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
        });
    });
});
