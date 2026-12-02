import { validateEnv } from './validate-env';

const STRONG_A = 'a'.repeat(64);
const STRONG_B = 'b'.repeat(64);

describe('validateEnv', () => {
  it('accepts distinct, long secrets in production', () => {
    const config = {
      NODE_ENV: 'production',
      JWT_SECRET: STRONG_A,
      REFRESH_JWT_SECRET: STRONG_B,
    };

    expect(validateEnv(config)).toBe(config);
  });

  it.each([
    ['a missing secret', { REFRESH_JWT_SECRET: STRONG_B }],
    [
      'the change-me placeholder',
      { JWT_SECRET: 'change-me', REFRESH_JWT_SECRET: STRONG_B },
    ],
    ['a short secret', { JWT_SECRET: 'short', REFRESH_JWT_SECRET: STRONG_B }],
    [
      'one secret for both kinds',
      { JWT_SECRET: STRONG_A, REFRESH_JWT_SECRET: STRONG_A },
    ],
  ])('refuses to boot production with %s', (_label, secrets) => {
    expect(() => validateEnv({ NODE_ENV: 'production', ...secrets })).toThrow(
      /Insecure JWT configuration/,
    );
  });

  it('only warns outside production so local setups keep booting', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        JWT_SECRET: 'change-me',
        REFRESH_JWT_SECRET: 'change-me',
      }),
    ).not.toThrow();
  });
});
