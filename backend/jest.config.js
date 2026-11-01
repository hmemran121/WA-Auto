module.exports = {
    testEnvironment: 'node',
    coverageThreshold: {
        global: {
            branches: 80,
            functions: 80,
            lines: 80,
            statements: 80,
        },
    },
    collectCoverageFrom: [
        'core/**/*.js',
        'modules/**/*.js',
        'utils/**/*.js',
        '!**/node_modules/**',
        '!**/tests/**',
        '!**/jest.config.js',
        '!**/server.js',
    ],
    testTimeout: 30000,
    verbose: true,
};
