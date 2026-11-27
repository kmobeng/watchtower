import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type Redis from 'ioredis';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { RedisService } from '../src/redis/redis.service';
import { RedisThrottlerStorage } from '../src/redis/redis-throttler.storage';
import { clearThrottleKeys } from './utils/throttle-keys';

describe('Rate limiting (live Redis)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let client: Redis;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.use(cookieParser());
    app.setGlobalPrefix('api/v1', { exclude: ['/'] });
    await app.init();
    client = app.get(RedisService).getClient();
  });

  beforeEach(async () => {
    await clearThrottleKeys(client);
  });

  afterAll(async () => {
    await clearThrottleKeys(client);
    await app.close();
  });

  it('blocks the sixth login attempt through the shared store', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@watchtower.local', password: 'password123' });

      // Bad credentials: the guard counts the request before the service runs.
      expect(response.status).toBe(409);
    }

    const blocked = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@watchtower.local', password: 'password123' });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('shares the counter and block across two storage instances', async () => {
    const redisService = { getClient: () => client } as unknown as RedisService;
    const first = new RedisThrottlerStorage(redisService);
    const second = new RedisThrottlerStorage(redisService);

    const ttl = 60_000;
    const limit = 2;
    const blockDuration = 60_000;
    const key = 'two-replica-proof';
    const name = 'default';

    await expect(
      first.increment(key, ttl, limit, blockDuration, name),
    ).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    await expect(
      second.increment(key, ttl, limit, blockDuration, name),
    ).resolves.toMatchObject({ totalHits: 2, isBlocked: false });

    await expect(
      second.increment(key, ttl, limit, blockDuration, name),
    ).resolves.toMatchObject({ totalHits: 3, isBlocked: true });

    // The block opened by replica two is visible to replica one.
    await expect(
      first.increment(key, ttl, limit, blockDuration, name),
    ).resolves.toMatchObject({ isBlocked: true });
  });
});
