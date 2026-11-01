const authService = require('../../core/auth/auth-service');
const { requireRole } = require('../../core/auth/auth-middleware');

describe('EAIOS Core Architecture Unit Tests - Authentication & RBAC', () => {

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
});
