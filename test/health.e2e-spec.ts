import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HealthModule } from '../src/health/health.module';
import { PrismaService } from '../src/prisma.service';
import { RedisService } from '../src/redis/redis.service';

describe('Health check (live Postgres + Redis)', () => {
  // Full AppModule boot (Prisma pools + BullMQ workers) can exceed the
  // default 5s hook timeout under parallel-suite load.
  jest.setTimeout(60000);

  describe('healthy dependencies', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();

      app = moduleFixture.createNestApplication();
      app.setGlobalPrefix('api/v1', { exclude: ['/', '/health'] });
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    it('GET /health returns 200 and reports both dependencies up', async () => {
      const response = await request(app.getHttpServer())
        .get('/health')
        .expect(200);

      expect(response.body).toMatchObject({
        status: 'ok',
        checks: {
          database: { status: 'up' },
          redis: { status: 'up' },
        },
      });
      expect(response.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('keeps GET / as the plain liveness response', async () => {
      await request(app.getHttpServer()).get('/').expect(200, 'Hello World!');
    });
  });

  describe('degraded dependency', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [HealthModule],
      })
        .overrideProvider(PrismaService)
        .useValue({
          $queryRaw: jest.fn().mockRejectedValue(new Error('database down')),
        })
        .overrideProvider(RedisService)
        .useValue({
          getClient: () => ({ ping: jest.fn().mockResolvedValue('PONG') }),
        })
        .compile();

      app = moduleFixture.createNestApplication();
      app.setGlobalPrefix('api/v1', { exclude: ['/', '/health'] });
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    it('GET /health returns 503 naming the failed check', async () => {
      const response = await request(app.getHttpServer())
        .get('/health')
        .expect(503);

      expect(response.body.status).toBe('error');
      expect(response.body.checks.database.status).toBe('down');
      expect(response.body.checks.redis.status).toBe('up');
      expect(response.body.checks.database.error).toBe('database down');
    });
  });
});
