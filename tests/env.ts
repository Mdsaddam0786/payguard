// Tests use their own database so they never touch dev data.
process.env.DATABASE_URL ??= 'postgres://payguard:payguard@localhost:5434/payguard_test';
process.env.MOCK_GATEWAY_SECRET ??= 'test_secret';
