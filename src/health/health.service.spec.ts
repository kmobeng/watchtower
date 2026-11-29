import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma.service';
import type { RedisService } from '../redis/redis.service';
import { HealthService } from './health.service';

describe('HealthService', () => {
  const queryRaw = jest.fn();
  const ping = jest.fn();
  const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
  const redis = { getClient: () => ({ ping }) } as unknown as RedisService;

  const originalNodeEnv = process.env.NODE_ENV;
  let service: HealthService;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    queryRaw.mockReset();
    ping.mockReset();
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    service = new HealthService(prisma, redis);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('reports ok when Postgres and Redis both answer', async () => {
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    ping.mockResolvedValue('PONG');

    const report = await service.check();

    expect(report.status).toBe('ok');
    expect(report.checks.database).toEqual({
      status: 'up',
      latencyMs: expect.any(Number),
    });
    expect(report.checks.redis).toEqual({
      status: 'up',
      latencyMs: expect.any(Number),
    });
    expect(report.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Date.parse(report.timestamp)).not.toBeNaN();
    expect(logSpy).toHaveBeenCalledWith(
      'Health check passed: database and Redis are up',
    );
  });

  it('reports error with the database reason when Postgres fails', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED 5433'));
    ping.mockResolvedValue('PONG');

    const report = await service.check();

    expect(report.status).toBe('error');
    expect(report.checks.database).toEqual({
      status: 'down',
      latencyMs: expect.any(Number),
      error: 'connect ECONNREFUSED 5433',
    });
    expect(report.checks.redis.status).toBe('up');
    expect(errorSpy).toHaveBeenCalledWith(
      'Health check failed (database: connect ECONNREFUSED 5433)',
    );
  });

  it('reports error with the Redis reason when Redis fails', async () => {
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    ping.mockRejectedValue(new Error('Connection is closed.'));

    const report = await service.check();

    expect(report.status).toBe('error');
    expect(report.checks.database.status).toBe('up');
    expect(report.checks.redis).toEqual({
      status: 'down',
      latencyMs: expect.any(Number),
      error: 'Connection is closed.',
    });
  });

  it('bounds a hanging probe instead of waiting for ioredis retries', async () => {
    jest.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => undefined));
    ping.mockResolvedValue('PONG');

    const pending = service.check();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(1_499);
    await Promise.resolve();
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    const report = await pending;

    expect(report.status).toBe('error');
    expect(report.checks.database.status).toBe('down');
    expect(report.checks.database.error).toBe(
      'database check timed out after 1500ms',
    );
  });

  it('omits dependency errors from the body in production but still logs them', async () => {
    process.env.NODE_ENV = 'production';
    queryRaw.mockRejectedValue(new Error('password=hunter2 at db:5433'));
    ping.mockResolvedValue('PONG');

    const report = await service.check();

    expect(report.status).toBe('error');
    expect(report.checks.database.status).toBe('down');
    expect(report.checks.database).not.toHaveProperty('error');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('password=hunter2 at db:5433'),
    );
  });

  it('logs only when overall readiness transitions', async () => {
    queryRaw.mockRejectedValue(new Error('db down'));
    ping.mockResolvedValue('PONG');

    await service.check();
    await service.check();
    expect(errorSpy).toHaveBeenCalledTimes(1);

    queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    const report = await service.check();

    expect(report.status).toBe('ok');
    expect(logSpy).toHaveBeenCalledWith(
      'Health recovered: database and Redis are up',
    );
  });
});
