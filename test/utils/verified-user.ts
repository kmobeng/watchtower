import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { PrismaService } from '../../src/prisma.service';

/**
 * Management routes require a verified email. Registers a user, marks the
 * address verified directly in the database (the code itself is covered by
 * the auth suites), then logs in again so the returned access token carries
 * `isEmailVerified: true`.
 */
export async function registerVerifiedUser(
  app: INestApplication,
  prisma: PrismaService,
  body: { email: string; password: string; name: string },
): Promise<{ token: string; userId: string }> {
  await request(app.getHttpServer())
    .post('/api/v1/auth/register')
    .send(body)
    .expect(201);

  const user = await prisma.user.update({
    where: { email: body.email },
    data: { isEmailVerified: true },
  });

  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .send({ email: body.email, password: body.password })
    .expect(200);

  return { token: login.body.token as string, userId: user.id };
}
