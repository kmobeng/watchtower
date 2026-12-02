import type { RedisService } from './redis.service';
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  TokenStoreService,
} from './token-store.service';

const TOKEN_TTL_SECONDS = 10 * 60;

describe('TokenStoreService', () => {
  let service: TokenStoreService;
  let client: {
    get: jest.Mock;
    getdel: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
    eval: jest.Mock;
  };

  beforeEach(() => {
    client = {
      get: jest.fn().mockResolvedValue(null),
      getdel: jest.fn().mockResolvedValue(null),
      eval: jest.fn().mockResolvedValue(0),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };

    service = new TokenStoreService({
      getClient: () => client,
    } as unknown as RedisService);
  });

  describe('email verification codes', () => {
    it('stores the hashed code per user with a 10 minute TTL', async () => {
      await service.issueEmailVerificationCode('user-1', 'hash-abc');

      expect(client.set).toHaveBeenCalledWith(
        'verify-email:user-1',
        'hash-abc',
        'EX',
        TOKEN_TTL_SECONDS,
      );
    });

    it('resets the miss counter whenever a new code is issued', async () => {
      await service.issueEmailVerificationCode('user-1', 'hash-abc');

      expect(client.del).toHaveBeenCalledWith('verify-email-attempts:user-1');
    });

    it('checks the code atomically against the code and miss-counter keys', async () => {
      client.eval.mockResolvedValue(1);

      const result = await service.consumeEmailVerificationCode(
        'user-1',
        'hash-abc',
      );

      expect(result).toBe(true);
      expect(client.eval).toHaveBeenCalledWith(
        expect.any(String),
        2,
        'verify-email:user-1',
        'verify-email-attempts:user-1',
        'hash-abc',
        String(EMAIL_CODE_MAX_ATTEMPTS),
      );
      // Comparison and deletion happen inside the script, not as separate calls.
      expect(client.get).not.toHaveBeenCalled();
      expect(client.del).not.toHaveBeenCalled();
    });

    it('rejects a wrong, expired or exhausted code', async () => {
      client.eval.mockResolvedValue(0);

      const result = await service.consumeEmailVerificationCode(
        'user-1',
        'hash-wrong',
      );

      expect(result).toBe(false);
    });

    it('caps guesses at a small number per issued code', () => {
      expect(EMAIL_CODE_MAX_ATTEMPTS).toBeGreaterThan(0);
      expect(EMAIL_CODE_MAX_ATTEMPTS).toBeLessThanOrEqual(10);
    });

    it('replacing an issue overwrites the previous code for that user', async () => {
      await service.issueEmailVerificationCode('user-1', 'hash-old');
      await service.issueEmailVerificationCode('user-1', 'hash-new');

      expect(client.set).toHaveBeenCalledTimes(2);
      expect(client.set).toHaveBeenLastCalledWith(
        'verify-email:user-1',
        'hash-new',
        'EX',
        TOKEN_TTL_SECONDS,
      );
    });
  });

  describe('pending email changes', () => {
    it('stores the hashed code per user with a 10 minute TTL', async () => {
      await service.issueEmailChange('user-1', 'hash-123');

      expect(client.set).toHaveBeenCalledWith(
        'email-change:user-1',
        'hash-123',
        'EX',
        TOKEN_TTL_SECONDS,
      );
    });

    it('consumes a matching code exactly once', async () => {
      client.get.mockResolvedValue('hash-123');

      const consumed = await service.consumeEmailChange('user-1', 'hash-123');

      expect(consumed).toBe(true);
      expect(client.del).toHaveBeenCalledWith('email-change:user-1');
    });

    it('rejects a wrong code without consuming the pending change', async () => {
      client.get.mockResolvedValue('hash-123');

      const consumed = await service.consumeEmailChange('user-1', 'nope');

      expect(consumed).toBe(false);
      expect(client.del).not.toHaveBeenCalled();
    });

    it('returns false when nothing is pending or it expired', async () => {
      const consumed = await service.consumeEmailChange('user-1', 'hash-123');
      expect(consumed).toBe(false);
      expect(client.del).not.toHaveBeenCalled();
    });
  });

  describe('password reset links', () => {
    it('stores the link keyed by hash plus an owner pointer for replacement', async () => {
      await service.issuePasswordReset('user-1', 'hash-1');

      expect(client.set).toHaveBeenCalledWith(
        'reset-pw:hash-1',
        'user-1',
        'EX',
        TOKEN_TTL_SECONDS,
      );
      expect(client.set).toHaveBeenCalledWith(
        'reset-pw-owner:user-1',
        'hash-1',
        'EX',
        TOKEN_TTL_SECONDS,
      );
    });

    it('deletes the previous link when a new one is requested', async () => {
      client.get.mockResolvedValue('hash-1');

      await service.issuePasswordReset('user-1', 'hash-2');

      expect(client.del).toHaveBeenCalledWith('reset-pw:hash-1');
      expect(client.set).toHaveBeenNthCalledWith(
        1,
        'reset-pw:hash-2',
        'user-1',
        'EX',
        TOKEN_TTL_SECONDS,
      );
      expect(client.set).toHaveBeenNthCalledWith(
        2,
        'reset-pw-owner:user-1',
        'hash-2',
        'EX',
        TOKEN_TTL_SECONDS,
      );
    });

    it('consumes by hash atomically, returns the owner and clears the pointer', async () => {
      client.getdel.mockResolvedValueOnce('user-1');

      const userId = await service.consumePasswordReset('hash-1');

      expect(userId).toBe('user-1');
      expect(client.getdel).toHaveBeenCalledWith('reset-pw:hash-1');
      expect(client.get).not.toHaveBeenCalled();
      expect(client.del).toHaveBeenCalledWith('reset-pw-owner:user-1');
    });

    it('returns null for an unknown or expired hash', async () => {
      const userId = await service.consumePasswordReset('unknown-hash');
      expect(userId).toBeNull();
      expect(client.del).not.toHaveBeenCalled();
    });
  });
});
