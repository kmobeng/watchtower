import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { RedisService } from './redis.service';

type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/**
 * Atomically counts a hit and, once the limit is exceeded, writes a block key.
 *
 * `KEYS` are hash-tagged with the throttle key so both keys land in the same
 * Redis Cluster slot. `ARGV` are milliseconds; the returned expiries are
 * converted to seconds by `increment`.
 *
 * Semantics mirror the default in-memory storage: the request that crosses the
 * limit is the one that opens the block, further requests during the block do
 * not add hits, and the counter starts fresh once the block expires.
 */
const INCREMENT_SCRIPT = `
local hitKey = KEYS[1]
local blockKey = KEYS[2]
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockDuration = tonumber(ARGV[3])

local blockPttl = redis.call('PTTL', blockKey)
if blockPttl > 0 then
  return { limit + 1, 0, 1, blockPttl }
end

-- blockDuration <= 0 means "count, but never block".
if blockDuration <= 0 then
  local hits = tonumber(redis.call('GET', hitKey) or '0')
  if hits >= limit then
    local pttl = redis.call('PTTL', hitKey)
    if pttl < 0 then
      pttl = 0
    end
    return { hits + 1, 0, 1, pttl }
  end

  local totalHits = redis.call('INCR', hitKey)
  if totalHits == 1 then
    redis.call('PEXPIRE', hitKey, ttl)
  end
  local pttl = redis.call('PTTL', hitKey)
  if pttl < 0 then
    redis.call('PEXPIRE', hitKey, ttl)
    pttl = ttl
  end
  return { totalHits, pttl, 0, 0 }
end

local totalHits = redis.call('INCR', hitKey)
local pttl = redis.call('PTTL', hitKey)
if pttl < 0 then
  redis.call('PEXPIRE', hitKey, ttl)
  pttl = ttl
end

if totalHits > limit then
  redis.call('SET', blockKey, '1', 'PX', blockDuration)
  -- The in-memory storage resets the hit list when a block is opened, and
  -- again when it expires; deleting now gives the same post-block window.
  redis.call('DEL', hitKey)
  return { totalHits, pttl, 1, blockDuration }
end

return { totalHits, pttl, 0, 0 }
`;

/**
 * Shared Redis-backed throttler storage.
 *
 * Every API replica points at the same Redis instance, so a client's budget is
 * enforced once instead of once per process. If Redis is unreachable the
 * storage fails open: the request is allowed and a warning is logged at most
 * once per `ERROR_LOG_INTERVAL_MS` so an outage does not flood the logs.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private static readonly ERROR_LOG_INTERVAL_MS = 10_000;
  private static readonly COMMAND_TIMEOUT_MS = 250;

  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private lastErrorLogAt = 0;

  constructor(private readonly redis: RedisService) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const hitKey = `throttle:{${key}:${throttlerName}}:hits`;
    const blockKey = `throttle:{${key}:${throttlerName}}:blocked`;

    try {
      const reply = await this.evalIncrement(
        hitKey,
        blockKey,
        ttl,
        limit,
        blockDuration,
      );

      if (!Array.isArray(reply) || reply.length < 4) {
        throw new Error('Unexpected throttler storage reply');
      }

      const [totalHits, timeToExpire, isBlocked, timeToBlockExpire] = reply.map(
        Number,
      ) as [number, number, number, number];

      return {
        totalHits,
        timeToExpire: Math.ceil(timeToExpire / 1000),
        isBlocked: isBlocked === 1,
        timeToBlockExpire: Math.ceil(timeToBlockExpire / 1000),
      };
    } catch (error) {
      return this.failOpen(ttl, error);
    }
  }

  /**
   * ioredis queues commands while disconnected and retries up to
   * `maxRetriesPerRequest` (20 by default), which can stall a request for
   * ~30s. Bound the wait so fail-open is actually available. A late reply is
   * harmless: it only records the hit that was already allowed.
   */
  private evalIncrement(
    hitKey: string,
    blockKey: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `Redis eval timed out after ${RedisThrottlerStorage.COMMAND_TIMEOUT_MS}ms`,
            ),
          ),
        RedisThrottlerStorage.COMMAND_TIMEOUT_MS,
      );
      timer.unref();

      this.redis
        .getClient()
        .eval(INCREMENT_SCRIPT, 2, hitKey, blockKey, ttl, limit, blockDuration)
        .then(
          (reply) => {
            clearTimeout(timer);
            resolve(reply);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
    });
  }

  private failOpen(ttl: number, error: unknown): ThrottlerStorageRecord {
    const now = Date.now();
    if (
      now - this.lastErrorLogAt >=
      RedisThrottlerStorage.ERROR_LOG_INTERVAL_MS
    ) {
      this.lastErrorLogAt = now;
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Redis throttler storage unavailable; allowing requests (${reason})`,
      );
    }

    return {
      totalHits: 0,
      timeToExpire: Math.ceil(ttl / 1000),
      isBlocked: false,
      timeToBlockExpire: 0,
    };
  }
}
