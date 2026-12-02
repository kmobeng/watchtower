import { Logger } from '@nestjs/common';

const PLACEHOLDER_SECRETS = new Set(['', 'change-me', 'changeme', 'secret']);
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/**
 * Fails fast on JWT configuration that would let anyone forge tokens.
 *
 * In production a missing, placeholder or short secret is fatal, and so is
 * reusing one secret for both token kinds. Outside production the same
 * problems only warn, so local setups keep booting.
 */
export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const isProduction = config.NODE_ENV === 'production';
  const problems: string[] = [];

  for (const name of ['JWT_SECRET', 'REFRESH_JWT_SECRET']) {
    const value = typeof config[name] === 'string' ? config[name] : '';

    if (PLACEHOLDER_SECRETS.has(value.trim().toLowerCase())) {
      problems.push(`${name} is missing or a placeholder`);
    } else if (isProduction && value.length < MIN_PRODUCTION_SECRET_LENGTH) {
      problems.push(
        `${name} must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`,
      );
    }
  }

  if (
    typeof config.JWT_SECRET === 'string' &&
    config.JWT_SECRET.length > 0 &&
    config.JWT_SECRET === config.REFRESH_JWT_SECRET
  ) {
    problems.push('JWT_SECRET and REFRESH_JWT_SECRET must be different');
  }

  if (problems.length > 0) {
    const message = `Insecure JWT configuration: ${problems.join('; ')}`;
    if (isProduction) {
      throw new Error(message);
    }
    new Logger('Config').warn(message);
  }

  return config;
}
