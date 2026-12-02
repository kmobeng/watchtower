import { Injectable } from '@nestjs/common';
import { RedisService } from './redis.service';

const TOKEN_TTL_SECONDS = 10 * 60;

/**
 * Wrong guesses allowed per issued verification code. The code is 6 digits
 * (900,000 values); without a cap, a few thousand IPs could brute-force it
 * inside its 10-minute life and verify an address they do not own.
 */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

/**
 * Compares and consumes a code in one step, counting misses.
 *
 * KEYS[1] code, KEYS[2] miss counter. ARGV[1] submitted hash, ARGV[2] max
 * misses. Returns 1 on match (both keys deleted), 0 otherwise. Reaching the
 * cap deletes the code, so the user must request a new one. Atomic, so two
 * concurrent correct submissions cannot both succeed.
 */
const CONSUME_EMAIL_CODE = `
local stored = redis.call('GET', KEYS[1])
if not stored then
  return 0
end
if stored == ARGV[1] then
  redis.call('DEL', KEYS[1], KEYS[2])
  return 1
end
local misses = redis.call('INCR', KEYS[2])
if misses == 1 then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl > 0 then
    redis.call('PEXPIRE', KEYS[2], ttl)
  end
end
if misses >= tonumber(ARGV[2]) then
  redis.call('DEL', KEYS[1], KEYS[2])
end
return 0
`;

export function emailCodeKey(userId: string): string {
  return `verify-email:${userId}`;
}

export function emailCodeAttemptsKey(userId: string): string {
  return `verify-email-attempts:${userId}`;
}

@Injectable()
export class TokenStoreService {
  constructor(private readonly redisService: RedisService) {}

  private client() {
    return this.redisService.getClient();
  }

  async issueEmailVerificationCode(
    userId: string,
    hashedCode: string,
  ): Promise<void> {
    await this.client().set(
      emailCodeKey(userId),
      hashedCode,
      'EX',
      TOKEN_TTL_SECONDS,
    );
    // A fresh code gets a fresh set of attempts.
    await this.client().del(emailCodeAttemptsKey(userId));
  }

  async consumeEmailVerificationCode(
    userId: string,
    hashedCode: string,
  ): Promise<boolean> {
    const result = await this.client().eval(
      CONSUME_EMAIL_CODE,
      2,
      emailCodeKey(userId),
      emailCodeAttemptsKey(userId),
      hashedCode,
      String(EMAIL_CODE_MAX_ATTEMPTS),
    );

    return Number(result) === 1;
  }

  async issueEmailChange(userId: string, hashedCode: string): Promise<void> {
    await this.client().set(
      `email-change:${userId}`,
      hashedCode,
      'EX',
      TOKEN_TTL_SECONDS,
    );
  }

  async consumeEmailChange(
    userId: string,
    hashedCode: string,
  ): Promise<boolean> {
    const key = `email-change:${userId}`;
    const raw = await this.client().get(key);
    if (!raw) {
      return false;
    }
    if (raw !== hashedCode) {
      return false;
    }

    await this.client().del(key);
    return true;
  }

  async issuePasswordReset(userId: string, tokenHash: string): Promise<void> {
    const client = this.client();
    const ownerKey = `reset-pw-owner:${userId}`;

    const previousHash = await client.get(ownerKey);
    if (previousHash) {
      await client.del(`reset-pw:${previousHash}`);
    }

    await client.set(`reset-pw:${tokenHash}`, userId, 'EX', TOKEN_TTL_SECONDS);
    await client.set(ownerKey, tokenHash, 'EX', TOKEN_TTL_SECONDS);
  }

  async consumePasswordReset(tokenHash: string): Promise<string | null> {
    const client = this.client();
    // GETDEL is atomic: of two concurrent submissions of one link, exactly one
    // gets the user id. GET-then-DEL would let both reset the password.
    const userId = await client.getdel(`reset-pw:${tokenHash}`);
    if (!userId) {
      return null;
    }

    await client.del(`reset-pw-owner:${userId}`);
    return userId;
  }
}
