import { Logger } from '@nestjs/common';
import { RedisService } from './redis.service';
import { RedisThrottlerStorage } from './redis-throttler.storage';

describe('RedisThrottlerStorage', () => {
  const evalMock = jest.fn();
  const redisService = {
    getClient: () => ({ eval: evalMock }),
  } as unknown as RedisService;

  let storage: RedisThrottlerStorage;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    evalMock.mockReset();
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    storage = new RedisThrottlerStorage(redisService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keys by throttle key and throttler name and converts ms to seconds', async () => {
    evalMock.mockResolvedValue([1, 59_999, 0, 0]);

    const record = await storage.increment(
      'abc123',
      60_000,
      5,
      60_000,
      'default',
    );

    expect(record).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(evalMock).toHaveBeenCalledWith(
      expect.any(String),
      2,
      'throttle:{abc123:default}:hits',
      'throttle:{abc123:default}:blocked',
      60_000,
      5,
      60_000,
    );
  });

  it('reports an active block with a second-granularity retry window', async () => {
    evalMock.mockResolvedValue([6, 1_000, 1, 900_000]);

    await expect(
      storage.increment('abc123', 60_000, 5, 900_000, 'default'),
    ).resolves.toEqual({
      totalHits: 6,
      timeToExpire: 1,
      isBlocked: true,
      timeToBlockExpire: 900,
    });
  });

  it('fails open when Redis rejects the call', async () => {
    evalMock.mockRejectedValue(new Error('redis down'));

    const record = await storage.increment(
      'abc123',
      60_000,
      5,
      60_000,
      'default',
    );

    expect(record).toEqual({
      totalHits: 0,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('fails open when Redis does not answer within the command timeout', async () => {
    jest.useFakeTimers();
    evalMock.mockReturnValue(new Promise(() => undefined));

    const pending = storage.increment('abc123', 60_000, 5, 60_000, 'default');
    await jest.advanceTimersByTimeAsync(249);
    await expect(
      Promise.race([
        pending.then(() => 'resolved'),
        Promise.resolve('still-waiting'),
      ]),
    ).resolves.toBe('still-waiting');

    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({
      totalHits: 0,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('fails open on an unexpected reply shape', async () => {
    evalMock.mockResolvedValue('not-an-array');

    await expect(
      storage.increment('abc123', 30_000, 5, 30_000, 'default'),
    ).resolves.toEqual({
      totalHits: 0,
      timeToExpire: 30,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('logs at most one warning per error window', async () => {
    evalMock.mockRejectedValue(new Error('redis down'));

    await storage.increment('abc123', 60_000, 5, 60_000, 'default');
    await storage.increment('abc124', 60_000, 5, 60_000, 'default');

    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
