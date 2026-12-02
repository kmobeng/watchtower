import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma.service';
import type { RedisService } from '../redis/redis.service';
import {
  DELETE_BATCH_SIZE,
  MAX_BATCHES_PER_RUN,
  RetentionService,
} from './retention.service';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('RetentionService', () => {
  let executeRaw: jest.Mock;
  let redisClient: { set: jest.Mock; eval: jest.Mock };

  const make = (env: Record<string, string> = {}) =>
    new RetentionService(
      { $executeRaw: executeRaw } as unknown as PrismaService,
      { getClient: () => redisClient } as unknown as RedisService,
      { get: (key: string) => env[key] } as unknown as ConfigService,
    );

  /** The SQL text of the Nth $executeRaw call (tagged-template strings). */
  const sqlOf = (call: number) =>
    (executeRaw.mock.calls[call][0] as TemplateStringsArray).join('?');
  /** The first interpolated value (the cutoff) of the Nth call. */
  const cutoffOf = (call: number) => executeRaw.mock.calls[call][1] as Date;

  beforeEach(() => {
    executeRaw = jest.fn().mockResolvedValue(0);
    redisClient = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
    };
  });

  it('deletes checks older than 30 days and processed outbox rows older than 7 by default', async () => {
    const now = new Date('2026-12-02T03:30:00Z');

    await make().run(now);

    expect(sqlOf(0)).toContain('DELETE FROM "checks"');
    expect(cutoffOf(0)).toEqual(new Date(now.getTime() - 30 * DAY_MS));
    expect(sqlOf(1)).toContain('DELETE FROM "OutboxEvent"');
    expect(sqlOf(1)).toContain('"processedAt" IS NOT NULL');
    expect(cutoffOf(1)).toEqual(new Date(now.getTime() - 7 * DAY_MS));
  });

  it('honours configured windows', async () => {
    const now = new Date('2026-12-02T03:30:00Z');

    await make({ CHECK_RETENTION_DAYS: '90', OUTBOX_RETENTION_DAYS: '2' }).run(
      now,
    );

    expect(cutoffOf(0)).toEqual(new Date(now.getTime() - 90 * DAY_MS));
    expect(cutoffOf(1)).toEqual(new Date(now.getTime() - 2 * DAY_MS));
  });

  it('keeps deleting full batches until a short one comes back', async () => {
    executeRaw
      .mockResolvedValueOnce(DELETE_BATCH_SIZE)
      .mockResolvedValueOnce(DELETE_BATCH_SIZE)
      .mockResolvedValueOnce(12)
      .mockResolvedValueOnce(3);

    const result = await make().run();

    expect(result).toEqual({
      checksDeleted: DELETE_BATCH_SIZE * 2 + 12,
      outboxEventsDeleted: 3,
      backlogRemaining: false,
    });
  });

  it('stops at the batch cap and reports the backlog', async () => {
    executeRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('').includes('"checks"') ? DELETE_BATCH_SIZE : 0,
      ),
    );

    const result = await make().run();

    expect(result.checksDeleted).toBe(DELETE_BATCH_SIZE * MAX_BATCHES_PER_RUN);
    expect(result.backlogRemaining).toBe(true);
  });

  it.each(['2', '0', '-5', 'abc', '3.5'])(
    'rejects CHECK_RETENTION_DAYS=%s, which would undercut the rollup recompute window',
    (value) => {
      expect(() => make({ CHECK_RETENTION_DAYS: value })).toThrow(
        /CHECK_RETENTION_DAYS/,
      );
    },
  );

  it('skips the scheduled run when another instance holds the lock', async () => {
    redisClient.set.mockResolvedValue(null);

    await make().runScheduled();

    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('runs unlocked when Redis is down, since deletes are idempotent', async () => {
    redisClient.set.mockRejectedValue(new Error('redis down'));

    await make().runScheduled();

    expect(executeRaw).toHaveBeenCalled();
    expect(redisClient.eval).not.toHaveBeenCalled();
  });

  it('releases the lock even when the run fails', async () => {
    executeRaw.mockRejectedValue(new Error('db down'));

    await make().runScheduled();

    expect(redisClient.eval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      'retention-lock',
      expect.any(String),
    );
  });
});
