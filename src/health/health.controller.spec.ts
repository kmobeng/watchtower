import type { Response } from 'express';
import { HealthController } from './health.controller';
import type { HealthService, ReadinessReport } from './health.service';

describe('HealthController', () => {
  const check = jest.fn();
  const healthService = { check } as unknown as HealthService;

  let controller: HealthController;
  let res: { status: jest.Mock; setHeader: jest.Mock };

  const report = (status: ReadinessReport['status']): ReadinessReport => ({
    status,
    timestamp: '2026-11-27T00:00:00.000Z',
    uptimeSeconds: 12,
    checks: {
      database: { status: status === 'ok' ? 'up' : 'down', latencyMs: 2 },
      redis: { status: 'up', latencyMs: 1 },
    },
  });

  beforeEach(() => {
    check.mockReset();
    res = { status: jest.fn(), setHeader: jest.fn() };
    controller = new HealthController(healthService);
  });

  it('returns the report with 200 when all dependencies are up', async () => {
    const healthy = report('ok');
    check.mockResolvedValue(healthy);

    await expect(controller.check(res as unknown as Response)).resolves.toBe(
      healthy,
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('returns the same body with 503 when a dependency is down', async () => {
    const degraded = report('error');
    check.mockResolvedValue(degraded);

    await expect(controller.check(res as unknown as Response)).resolves.toBe(
      degraded,
    );
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });
});
