import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma.service';
import { RedisService } from '../redis/redis.service';
import { DAY_MS } from '../rollups/bucket';

export const DEFAULT_CHECK_RETENTION_DAYS = 30;
export const DEFAULT_OUTBOX_RETENTION_DAYS = 7;

/**
 * Raw checks must outlive the daily rollup's recompute window (the previous
 * two days), or a re-run would rebuild a bucket from partially deleted rows.
 */
export const MIN_CHECK_RETENTION_DAYS = 3;

/** Rows per DELETE. Small enough to keep each statement's locks short. */
export const DELETE_BATCH_SIZE = 5_000;

/**
 * Batches per run. Bounds one run's duration; a backlog (for example, the
 * first run on an old database) drains over several nightly runs.
 */
export const MAX_BATCHES_PER_RUN = 200;

// A fixed constant, not input: inlined so LIMIT never depends on how the
// driver types a bound number.
const BATCH_LIMIT = Prisma.raw(String(DELETE_BATCH_SIZE));

const LOCK_KEY = 'retention-lock';
const LOCK_TTL_MS = 30 * 60 * 1000;

const RELEASE_IF_OWNER = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export interface RetentionRunResult {
  checksDeleted: number;
  outboxEventsDeleted: number;
  /** True when the batch cap was hit and old rows remain for the next run. */
  backlogRemaining: boolean;
}

/**
 * Deletes raw data past its retention window.
 *
 * Each monitor writes one check per interval per region (1,440 rows a day
 * for a 60s monitor in one region), and nothing removed them, so the table
 * and its indexes grew forever. Uptime history is served from check_rollups,
 * which are kept; only the raw rows go.
 *
 * Processed outbox events are removed too. Their payloads are scrubbed of
 * tokens when dispatched, but the rows themselves serve no purpose after
 * delivery beyond short-term debugging.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);
  readonly checkRetentionDays: number;
  readonly outboxRetentionDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.checkRetentionDays = parseDays(
      'CHECK_RETENTION_DAYS',
      config.get<string>('CHECK_RETENTION_DAYS'),
      DEFAULT_CHECK_RETENTION_DAYS,
      MIN_CHECK_RETENTION_DAYS,
    );
    this.outboxRetentionDays = parseDays(
      'OUTBOX_RETENTION_DAYS',
      config.get<string>('OUTBOX_RETENTION_DAYS'),
      DEFAULT_OUTBOX_RETENTION_DAYS,
      1,
    );
  }

  /** 03:30 UTC, after the daily rollup (00:10) has finished. */
  @Cron('0 30 3 * * *', { timeZone: 'UTC' })
  async runScheduled(): Promise<void> {
    const token = await this.acquireLock();
    if (token === null) {
      this.logger.debug('Retention run claimed by another instance, skipping');
      return;
    }

    try {
      await this.run();
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'Retention run failed',
      );
    } finally {
      if (token !== undefined) {
        await this.releaseLock(token);
      }
    }
  }

  async run(now: Date = new Date()): Promise<RetentionRunResult> {
    const checkCutoff = new Date(
      now.getTime() - this.checkRetentionDays * DAY_MS,
    );
    const outboxCutoff = new Date(
      now.getTime() - this.outboxRetentionDays * DAY_MS,
    );

    const checks = await this.deleteInBatches(
      () =>
        this.prisma.$executeRaw`
        DELETE FROM "checks"
        WHERE "id" IN (
          SELECT "id" FROM "checks"
          WHERE "checked_at" < ${checkCutoff}
          LIMIT ${BATCH_LIMIT}
        )`,
    );

    // Only processed rows: an unprocessed event is a pending email or alert.
    const outbox = await this.deleteInBatches(
      () =>
        this.prisma.$executeRaw`
        DELETE FROM "OutboxEvent"
        WHERE "id" IN (
          SELECT "id" FROM "OutboxEvent"
          WHERE "processedAt" IS NOT NULL AND "processedAt" < ${outboxCutoff}
          LIMIT ${BATCH_LIMIT}
        )`,
    );

    const result: RetentionRunResult = {
      checksDeleted: checks.deleted,
      outboxEventsDeleted: outbox.deleted,
      backlogRemaining: checks.capped || outbox.capped,
    };

    this.logger.log(
      {
        ...result,
        checkCutoff: checkCutoff.toISOString(),
        outboxCutoff: outboxCutoff.toISOString(),
      },
      'Retention run finished',
    );

    return result;
  }

  private async deleteInBatches(
    deleteBatch: () => Promise<number>,
  ): Promise<{ deleted: number; capped: boolean }> {
    let deleted = 0;

    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const count = await deleteBatch();
      deleted += count;
      if (count < DELETE_BATCH_SIZE) {
        return { deleted, capped: false };
      }
    }

    return { deleted, capped: true };
  }

  /**
   * Token when claimed, null when another instance holds the lock, undefined
   * when Redis is unavailable. Deletes are idempotent, so running unlocked
   * during a Redis outage only costs duplicate work.
   */
  private async acquireLock(): Promise<string | null | undefined> {
    const token = randomUUID();
    try {
      const result = await this.redis
        .getClient()
        .set(LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX');
      return result === 'OK' ? token : null;
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Retention lock unavailable; running without a lock',
      );
      return undefined;
    }
  }

  private async releaseLock(token: string): Promise<void> {
    try {
      await this.redis.getClient().eval(RELEASE_IF_OWNER, 1, LOCK_KEY, token);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Failed to release retention lock',
      );
    }
  }
}

function parseDays(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;

  const days = Number(raw);
  if (!Number.isInteger(days) || days < min) {
    throw new Error(
      `${name} must be an integer of at least ${min} (got "${raw}")`,
    );
  }
  return days;
}
