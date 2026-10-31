const authService = require('../../core/auth/auth-service');
const { requireRole } = require('../../core/auth/auth-middleware');
const fishService = require('../../modules/fish-business/fish-service');

describe('EAIOS Core Architecture & Fish Domain Unit Tests', () => {

    describe('1. Global Authentication Security', () => {
        test('Password hashing and verification should succeed', async () => {
            const rawPassword = 'SecurePassword@2026';
            const hash = await authService.hashPassword(rawPassword);

            expect(hash).toBeDefined();
            expect(hash).not.toBe(rawPassword);

            const isMatch = await authService.comparePassword(rawPassword, hash);
            expect(isMatch).toBe(true);

            const isWrongMatch = await authService.comparePassword('WrongPassword', hash);
            expect(isWrongMatch).toBe(false);
        });

        test('JWT Token Generation should output valid access and refresh tokens', () => {
            const mockUser = {
                id: '11111111-1111-1111-1111-111111111111',
                tenant_id: '00000000-0000-0000-0000-000000000001',
                role: 'superadmin',
                email: 'admin@fishbusiness.com',
                name: 'Master Admin'
            };

            const tokens = authService.generateTokens(mockUser);
            expect(tokens.accessToken).toBeDefined();
            expect(tokens.refreshToken).toBeDefined();
            expect(tokens.expiresAt).toBeInstanceOf(Date);
        });

        test('requireRole middleware should enforce RBAC correctly', () => {
            const middleware = requireRole(['manager', 'operator']);

            // Mock SuperAdmin: Should bypass and pass
            const reqSuperAdmin = { user: { role: 'superadmin' } };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            middleware(reqSuperAdmin, res, next);
            expect(next).toHaveBeenCalled();

            // Mock Operator: Should pass
            const reqOperator = { user: { role: 'operator' } };
            const nextOperator = jest.fn();
            middleware(reqOperator, res, nextOperator);
            expect(nextOperator).toHaveBeenCalled();

            // Mock Unauthorized Role (e.g. guest/viewer): Should return 403
            const reqViewer = { user: { role: 'viewer' } };
            const nextViewer = jest.fn();
            middleware(reqViewer, res, nextViewer);
            expect(res.status).toHaveBeenCalledWith(403);
            expect(nextViewer).not.toHaveBeenCalled();
        });
    });

    describe('2. Fish Business Calculation & Spintax Engine', () => {
        test('calculateFishOrder handles whole fish correctly (0% dressing loss)', () => {
            const calc = fishService.calculateFishOrder({
                grossWeightKg: 5,
                pricePerKg: 400,
                cutStyle: 'whole',
                iceBoxFee: 100,
                deliveryCharge: 80,
                discount: 50
            });

            expect(calc.grossWeightKg).toBe(5);
            expect(calc.estimatedNetWeightKg).toBe(5);
            expect(calc.fishSubtotal).toBe(2000);
            // 2000 + 100 + 80 - 50 = 2130
            expect(calc.totalAmount).toBe(2130);
        });

        test('calculateFishOrder calculates 15% dressing loss for steaks cutting', () => {
            const calc = fishService.calculateFishOrder({
                grossWeightKg: 10,
                pricePerKg: 500,
                cutStyle: 'steaks',
                iceBoxFee: 0,
                deliveryCharge: 0,
                discount: 0
            });

            expect(calc.lossPercent).toBe(15);
            // 10 * (1 - 0.15) = 8.5 kg
            expect(calc.estimatedNetWeightKg).toBe(8.5);
            expect(calc.totalAmount).toBe(5000);
        });

        test('generateDailyRateSpintax produces Spintax formatted anti-ban broadcast template', () => {
            const items = [
                { name: 'পদ্মার রুই', size: '২ - ৩ কেজি', wholesaleRate: '৩৫০', retailRate: '৪২০' },
                { name: 'চাঁদপুরের ইলিশ', size: '১ কেজি+', wholesaleRate: '১৪০০', retailRate: '১৬০০' }
            ];

            const template = fishService.generateDailyRateSpintax(items, '৩১ অক্টোবর ২০২৬', 'সীমিত স্টক');

            expect(template).toContain('{আসসালামু আলাইকুম|নমস্কার|সুপ্রিয় গ্রাহক}');
            expect(template).toContain('পদ্মার রুই');
            expect(template).toContain('চাঁদপুরের ইলিশ');
            expect(template).toContain('৩৫০');
            expect(template).toContain('১৪০০');
            expect(template).toContain('সীমিত স্টক');
        });
    });
});

