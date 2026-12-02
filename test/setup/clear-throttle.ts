import 'dotenv/config';
import Redis from 'ioredis';
import { clearThrottleKeys } from '../utils/throttle-keys';

// E2E monitors target stub servers on 127.0.0.1, which production refuses
// as an SSRF guard. Opt in for the test run only.
process.env.CHECK_ALLOW_PRIVATE_TARGETS ??= 'true';

let client: Redis | undefined;

/**
 * E2E suites boot the full API against one live Redis instance. The shared
 * throttler now keeps its counters there too, so a previous suite's auth calls
 * would count against the next suite's 5-per-15-minute window. Clear them
 * before each suite; production code has no test-only bypass.
 */
beforeAll(async () => {
  client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  await client.ping();
  await clearThrottleKeys(client);
});

afterAll(async () => {
  if (client && client.status !== 'end') {
    await client.quit();
  }
});
