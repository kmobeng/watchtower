import { Controller, Get, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { HealthService, type ReadinessReport } from './health.service';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * Readiness probe. Returns 200 when every dependency is up and 503 when one
   * is down, with the same structured body either way.
   *
   * `@Res({ passthrough: true })` is required: throwing an exception instead
   * would hand the body to `AllExceptionsFilter`, which rewrites it.
   * `@SkipThrottle` keeps a 429 from ever marking the container unhealthy.
   */
  @SkipThrottle()
  @Get()
  async check(
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReadinessReport> {
    const report = await this.healthService.check();

    res.setHeader('Cache-Control', 'no-store');
    res.status(report.status === 'ok' ? 200 : 503);

    return report;
  }
}
