import type Redis from 'ioredis';

/**
 * Test-only helper: drop every rate-limit key so suites that share the live
 * Redis instance start with a clean throttle window. Uses SCAN so it never
 * blocks Redis with a KEYS call.
 */
export async function clearThrottleKeys(client: Redis): Promise<void> {
  let cursor = '0';

  do {
    const [nextCursor, keys] = await client.scan(
      cursor,
      'MATCH',
      'throttle:*',
      'COUNT',
      100,
    );
    cursor = nextCursor;

    if (keys.length > 0) {
      await client.del(...keys);
    }
  } while (cursor !== '0');
}
