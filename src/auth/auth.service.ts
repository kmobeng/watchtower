import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { RegisterDto } from './dto/register.dto';
import bcrypt from 'bcrypt';
import { User } from '../../generated/prisma/client';
import crypto from 'crypto';
import { TokenUtils } from './utils/auth.util';
import { OutboxService } from '../outbox/outbox.service';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service';
import { TokenStoreService } from '../redis/token-store.service';

/**
 * A real bcrypt hash (cost 12, same as stored passwords) of a random string
 * nobody knows. Comparing against it when the email is unknown makes the miss
 * cost the same as a wrong password.
 */
const DUMMY_PASSWORD_HASH =
  '$2b$12$eLcdgmNI.7ry9CstjNr0i.Rh329vuvnip./SGiG5H0XrJ0QTimBse';

@Injectable()
export class AuthService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly tokenUtils: TokenUtils,
    private readonly configService: ConfigService,
    private readonly outboxService: OutboxService,
    private readonly redisService: RedisService,
    private readonly tokenStoreService: TokenStoreService,
  ) {}

  async registerService(
    registerDto: RegisterDto,
  ): Promise<Omit<User, 'password'> & { refreshToken: string }> {
    const existingUser = await this.prismaService.user.findUnique({
      where: { email: registerDto.email },
    });

    if (existingUser) {
      throw new ConflictException(
        'This user already has an account. Please log in instead.',
      );
    }

    const hashpassword = await bcrypt.hash(registerDto.password, 12);

    const userId = crypto.randomUUID();

    const { token, hashedToken: hashedVerificationToken } =
      this.emailTokenGeneration();

    try {
      await this.tokenStoreService.issueEmailVerificationCode(
        userId,
        hashedVerificationToken,
      );
    } catch (_error) {
      throw new ServiceUnavailableException(
        'Registration is temporarily unavailable. Please try again.',
      );
    }

    return this.prismaService.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          id: userId,
          email: registerDto.email,
          password: hashpassword,
          name: registerDto.name,
        },
      });

      const refreshToken = this.tokenUtils.generateRefreshToken({
        sub: user.id,
      });

      const hashedToken = crypto
        .createHash('sha256')
        .update(refreshToken)
        .digest('hex');

      await tx.refreshToken.create({
        data: {
          token: hashedToken,
          userId: user.id,
          expiresAt: new Date(
            Date.now() +
              Number(this.configService.get('REFRESH_JWT_COOKIE_EXPIRES_IN')) *
                24 *
                60 *
                60 *
                1000,
          ),
        },
      });

      await this.outboxService.createEvent(tx, {
        aggregateId: user.id,
        aggregateType: 'user',
        eventType: 'user-registered',
        payload: {
          email: user.email,
          verificationToken: token,
        },
      });

      const { password: _, ...userWithoutPassword } = user;
      return { ...userWithoutPassword, refreshToken };
    });
  }

  emailTokenGeneration(): { token: string; hashedToken: string } {
    const token = crypto.randomInt(100000, 999999).toString();
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    return { token, hashedToken };
  }

  async loginService(
    email: string,
    password: string,
  ): Promise<Omit<User, 'password'> & { refreshToken: string }> {
    const user = await this.prismaService.user.findUnique({
      where: { email },
    });

    // Always pay for one bcrypt compare. Skipping it for unknown emails makes
    // those responses ~100x faster, which reveals which emails are registered.
    const passwordMatches = await bcrypt.compare(
      password,
      user?.password ?? DUMMY_PASSWORD_HASH,
    );

    if (!user || !passwordMatches) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const refreshToken = this.tokenUtils.generateRefreshToken({
      sub: user.id,
    });

    const hashedToken = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    await this.prismaService.refreshToken.create({
      data: {
        token: hashedToken,
        userId: user.id,
        expiresAt: new Date(
          Date.now() +
            Number(this.configService.get('REFRESH_JWT_COOKIE_EXPIRES_IN')) *
              24 *
              60 *
              60 *
              1000,
        ),
      },
    });

    const { password: _, ...userWithoutPassword } = user;

    return { ...userWithoutPassword, refreshToken };
  }

  async refreshTokenService(
    hashRefreshToken: string,
    userId: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const refreshTokenRecord = await this.prismaService.refreshToken.findFirst({
      where: {
        token: hashRefreshToken,
        userId,
        expiresAt: {
          gt: new Date(),
        },
      },
      include: {
        user: true,
      },
    });

    if (!refreshTokenRecord || refreshTokenRecord.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const accessPayload = {
      sub: refreshTokenRecord.user.id,
      email: refreshTokenRecord.user.email,
      role: refreshTokenRecord.user.role,
      provider: refreshTokenRecord.user.provider!,
      isEmailVerified: refreshTokenRecord.user.isEmailVerified,
    };

    const newRefreshToken = this.tokenUtils.generateRefreshToken({
      sub: refreshTokenRecord.user.id,
    });

    const newHashedRefreshToken = crypto
      .createHash('sha256')
      .update(newRefreshToken)
      .digest('hex');

    // Rotate only if the row still holds the token we were given. With a
    // plain update-by-id, two concurrent refreshes with one token would both
    // "win" and each get a new token, though only the last one stays valid.
    const rotated = await this.prismaService.refreshToken.updateMany({
      where: { id: refreshTokenRecord.id, token: hashRefreshToken },
      data: {
        token: newHashedRefreshToken,
        expiresAt: new Date(
          Date.now() +
            Number(this.configService.get('REFRESH_JWT_COOKIE_EXPIRES_IN')) *
              24 *
              60 *
              60 *
              1000,
        ),
      },
    });

    if (rotated.count === 0) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // Issued only after the rotation is won, so a losing request gets nothing.
    const newAccessToken =
      await this.tokenUtils.generateAccessToken(accessPayload);

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    };
  }

  async logoutService(
    userId: string,
    token: string,
    remainingTTl: number,
    jti: string,
  ): Promise<void> {
    this.tokenUtils.verifyRefreshToken(token);

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    await this.prismaService.refreshToken.deleteMany({
      where: {
        userId,
        token: hashedToken,
      },
    });

    if (remainingTTl > 0) {
      await this.redisService
        .getClient()
        .set(`blacklist:${jti}`, 'true', 'EX', remainingTTl);
    }
  }

  async logoutAllService(
    userId: string,
    remainingTTl: number,
    jti: string,
  ): Promise<void> {
    await this.tokenUtils.revokeAllAccessTokens(userId);

    await this.prismaService.refreshToken.deleteMany({
      where: { userId },
    });

    if (remainingTTl > 0) {
      await this.redisService
        .getClient()
        .set(`blacklist:${jti}`, 'true', 'EX', remainingTTl);
    }
  }

  async forgotPasswordService(email: string): Promise<void> {
    const user = await this.prismaService.user.findUnique({
      where: { email },
    });

    if (!user) {
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    // Store in Redis first so an outage never emails a dead link
    try {
      await this.tokenStoreService.issuePasswordReset(user.id, hashedToken);
    } catch (_error) {
      throw new ServiceUnavailableException(
        'Unable to process your request right now. Please try again.',
      );
    }

    await this.outboxService.createEvent(this.prismaService, {
      aggregateId: user.id,
      aggregateType: 'user',
      eventType: 'password-reset-requested',
      payload: {
        email: user.email,
        resetToken: token,
      },
    });
  }

  async resetPasswordService(token: string, password: string): Promise<void> {
    const userId = await this.tokenStoreService.consumePasswordReset(token);

    if (!userId) {
      throw new BadRequestException('Invalid or expired reset url');
    }

    await this.prismaService.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          password,
          passwordChangedAt: new Date(),
        },
      });

      await tx.refreshToken.deleteMany({
        where: { userId },
      });
    });

    await this.tokenUtils.revokeAllAccessTokens(userId);
  }

  async requestEmailVerificationService(
    email: string,
    userId: string,
  ): Promise<void> {
    const { token, hashedToken: hashedVerificationToken } =
      this.emailTokenGeneration();

    try {
      await this.tokenStoreService.issueEmailVerificationCode(
        userId,
        hashedVerificationToken,
      );
    } catch (_error) {
      throw new ServiceUnavailableException(
        'Unable to send a verification code right now. Please try again.',
      );
    }

    await this.outboxService.createEvent(this.prismaService, {
      aggregateId: userId,
      aggregateType: 'user',
      eventType: 'email-verification-requested',
      payload: {
        email,
        token,
      },
    });
  }

  async verifyEmailTokenService(
    token: string,
    userId: string,
    jti: string,
    ttl: number,
  ): Promise<void> {
    const consumed = await this.tokenStoreService.consumeEmailVerificationCode(
      userId,
      token,
    );

    if (!consumed) {
      throw new BadRequestException('Invalid or expired verification token');
    }

    await this.prismaService.user.update({
      where: { id: userId },
      data: {
        isEmailVerified: true,
      },
    });

    if (ttl > 0) {
      await this.redisService
        .getClient()
        .set(`blacklist:${jti}`, 'true', 'EX', ttl);
    }
  }

  async createRefreshToken(
    refreshToken: string,
    userId: string,
  ): Promise<void> {
    const hashedToken = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    await this.prismaService.refreshToken.create({
      data: {
        token: hashedToken,
        userId,
        expiresAt: new Date(
          Date.now() +
            Number(this.configService.get('REFRESH_JWT_COOKIE_EXPIRES_IN')) *
              24 *
              60 *
              60 *
              1000,
        ),
      },
    });
  }
}
