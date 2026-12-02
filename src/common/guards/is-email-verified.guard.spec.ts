import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { IsEmailVerifiedGuard } from './is-email-verified.guard';

const contextFor = (user: unknown) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

describe('IsEmailVerifiedGuard', () => {
  const guard = new IsEmailVerifiedGuard();

  it('lets a verified user through', () => {
    expect(guard.canActivate(contextFor({ isEmailVerified: true }))).toBe(true);
  });

  it('refuses an unverified user', () => {
    expect(() =>
      guard.canActivate(contextFor({ isEmailVerified: false })),
    ).toThrow(ForbiddenException);
  });

  it('refuses when no authenticated user is attached', () => {
    expect(() => guard.canActivate(contextFor(undefined))).toThrow(
      ForbiddenException,
    );
  });
});
