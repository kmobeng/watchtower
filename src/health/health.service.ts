import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { RedisService } from '../redis/redis.service';

export type DependencyStatus = 'up' | 'down';
export type ReadinessStatus = 'ok' | 'error';

export interface DependencyCheck {
  status: DependencyStatus;
  latencyMs: number;
  /** Only present outside production, where the report is sanitized. */
  error?: string;
}

export interface ReadinessReport {
  status: ReadinessStatus;
  timestamp: string;
  uptimeSeconds: number;
  checks: {
    database: DependencyCheck;
    redis: DependencyCheck;
  };
}

/**
 * Deep readiness check for the dependencies the API needs to serve requests:
 * Postgres (all feature data) and Redis (rate limiting, JWT blacklist, token
 * and reset state, pub/sub, BullMQ). Email/SMS are outbound integrations and
 * the worker fleet has no HTTP surface, so neither is probed here.
 */
@Injectable()
export class HealthService {
  /**
   * ioredis queues commands while disconnected and retries up to its
   * `maxRetriesPerRequest` (20 by default), which can stall a probe for ~30s.
   * Postgres can hang the same way on a dead socket. Bound each check so the
   * endpoint always answers inside the Docker healthcheck timeout (5s).
   */
  private static readonly CHECK_TIMEOUT_MS = 1_500;

  private readonly logger = new Logger(HealthService.name);
  private lastStatus: ReadinessStatus | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async check(): Promise<ReadinessReport> {
    const [database, redis] = await Promise.all([
      this.runCheck('database', () => this.prisma.$queryRaw`SELECT 1`),
      this.runCheck('redis', () => this.redis.getClient().ping()),
    ]);

    const status: ReadinessStatus =
      database.status === 'up' && redis.status === 'up' ? 'ok' : 'error';

    this.logTransition(status, { database, redis });

    // Error messages can name hosts, ports, or credentials. Keep them for
    // local debugging only; logs above always carry the real reason.
    if (process.env.NODE_ENV === 'production') {
      delete database.error;
      delete redis.error;
    }

    return {
      status,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      checks: { database, redis },
    };
  }

  private async runCheck(
    label: 'database' | 'redis',
    probe: () => Promise<unknown>,
  ): Promise<DependencyCheck> {
    const startedAt = Date.now();

    try {
      await this.withTimeout(probe(), label);
      return { status: 'up', latencyMs: Date.now() - startedAt };
    } catch (error) {
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private withTimeout<T>(promise: PromiseLike<T>, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `${label} check timed out after ${HealthService.CHECK_TIMEOUT_MS}ms`,
          ),
        );
      }, HealthService.CHECK_TIMEOUT_MS);
      timer.unref();

      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /**
   * Log the real cause when overall readiness changes. A 15s probe would
   * otherwise flood the logs with the same failure while a dependency is down.
   */
  private logTransition(
    status: ReadinessStatus,
    checks: { database: DependencyCheck; redis: DependencyCheck },
  ): void {
    if (this.lastStatus === status) {
      return;
    }

    const previous = this.lastStatus;
    this.lastStatus = status;

    if (status === 'ok') {
      this.logger.log(
        previous === 'error'
          ? 'Health recovered: database and Redis are up'
          : 'Health check passed: database and Redis are up',
      );
      return;
    }

    const failures = Object.entries(checks)
      .filter(([, check]) => check.status === 'down')
      .map(([name, check]) => `${name}: ${check.error ?? 'unavailable'}`)
      .join('; ');

    this.logger.error(`Health check failed (${failures})`);
  }
}
