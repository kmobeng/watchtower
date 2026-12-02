import { Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * The single owner of PrismaService.
 *
 * Feature modules import this instead of listing PrismaService as their own
 * provider. Each listing creates a separate instance with its own pg Pool
 * (10 connections by default), so a dozen modules meant a dozen pools and up
 * to ~120 Postgres connections per process, against Postgres' default limit
 * of 100. Nest modules are singletons, so importing this everywhere shares
 * one client and one pool.
 */
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
