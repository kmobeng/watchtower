// Must run before any module reads process.env (region config is read at
// import time). Keep this the first import in the file.
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import cookieParser from 'cookie-parser';
import { ValidationPipe } from '@nestjs/common';
import { AllExceptionsFilter } from './common/filters/all-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Without this, SIGTERM (docker stop, rolling deploys) kills the process
  // without running onModuleDestroy: Redis and Postgres connections are never
  // closed and BullMQ workers are cut off mid-job.
  app.enableShutdownHooks();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      disableErrorMessages: process.env.NODE_ENV === 'production',
    }),
  );

  app.use(cookieParser());

  app.setGlobalPrefix('api/v1', {
    // `/` is the liveness/back-compat probe; `/health` is the deep readiness
    // probe. Both must stay unprefixed for Docker and external probes.
    exclude: ['/', '/health'],
  });

  app.useGlobalFilters(new AllExceptionsFilter());

  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
