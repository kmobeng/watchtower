import type { PrismaService } from '../prisma.service';
import type { NotificationService } from '../notification/notification.service';
import type { IncidentNotificationsService } from '../incident-notifications/incident-notifications.service';
import type { FlapDetectorService } from '../flapping/flap-detector.service';
import { OutboxPoller, scrubSecrets } from './outbox-poller';

const makeEvent = (overrides: Record<string, any> = {}) => ({
  id: 'event-1',
  aggregateId: 'user-1',
  aggregateType: 'user',
  eventType: 'user-registered',
  payload: { email: 'jane@example.com', verificationToken: '123456' },
  createdAt: new Date('2026-01-01T00:00:00Z'),
  processedAt: null,
  ...overrides,
});

describe('OutboxPoller', () => {
  let poller: OutboxPoller;
  let findMany: jest.Mock;
  let update: jest.Mock;
  let enqueueEmailVerification: jest.Mock;
  let enqueuePasswordReset: jest.Mock;
  let enqueueEmailChangeNotice: jest.Mock;
  let enqueueIncidentNotification: jest.Mock;
  let flaps: { isFlapping: jest.Mock };
  let loggerWarn: jest.Mock;
  let loggerError: jest.Mock;

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([]);
    update = jest.fn().mockResolvedValue(undefined);
    enqueueEmailVerification = jest.fn().mockResolvedValue(undefined);
    enqueuePasswordReset = jest.fn().mockResolvedValue(undefined);
    enqueueEmailChangeNotice = jest.fn().mockResolvedValue(undefined);
    enqueueIncidentNotification = jest.fn().mockResolvedValue(undefined);
    flaps = { isFlapping: jest.fn().mockResolvedValue(false) };

    poller = new OutboxPoller(
      {
        outboxEvent: { findMany, update },
      } as unknown as PrismaService,
      {
        enqueueEmailVerification,
        enqueuePasswordReset,
        enqueueEmailChangeNotice,
      } as unknown as NotificationService,
      {
        enqueue: enqueueIncidentNotification,
      } as unknown as IncidentNotificationsService,
      flaps as unknown as FlapDetectorService,
    );

    loggerWarn = jest.fn();
    loggerError = jest.fn();
    (poller as any).logger = {
      warn: loggerWarn,
      error: loggerError,
    };
  });

  it('queries unprocessed events oldest-first in batches of 50', async () => {
    await poller.dispatchOutboxEvents();

    expect(findMany).toHaveBeenCalledWith({
      where: { processedAt: null },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('skips a tick while the previous one is still running', async () => {
    let releaseFirst!: () => void;
    findMany.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve([makeEvent()]);
        }),
    );

    const first = poller.dispatchOutboxEvents();
    // Second cron tick fires before the first batch finished.
    await poller.dispatchOutboxEvents();

    expect(findMany).toHaveBeenCalledTimes(1);

    releaseFirst();
    await first;

    expect(enqueueEmailVerification).toHaveBeenCalledTimes(1);
  });

  it('runs again once the previous tick has finished, even if it threw', async () => {
    findMany.mockRejectedValueOnce(new Error('db down'));

    await expect(poller.dispatchOutboxEvents()).rejects.toThrow('db down');
    await poller.dispatchOutboxEvents();

    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('does nothing when there are no pending events', async () => {
    await poller.dispatchOutboxEvents();

    expect(enqueueEmailVerification).not.toHaveBeenCalled();
    expect(enqueuePasswordReset).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('routes user-registered events to the verification email queue', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        payload: { email: 'jane@example.com', verificationToken: '123456' },
      }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(enqueueEmailVerification).toHaveBeenCalledWith({
      to: 'jane@example.com',
      token: '123456',
    });
    expect(enqueuePasswordReset).not.toHaveBeenCalled();
  });

  it('routes password-reset-requested events to the reset email queue using resetToken', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        eventType: 'password-reset-requested',
        payload: { email: 'jane@example.com', resetToken: 'abc123' },
      }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(enqueuePasswordReset).toHaveBeenCalledWith({
      to: 'jane@example.com',
      token: 'abc123',
    });
  });

  it('routes email-verification-requested events to the verification email queue using token', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        eventType: 'email-verification-requested',
        payload: { email: 'jane@example.com', token: '654321' },
      }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(enqueueEmailVerification).toHaveBeenCalledWith({
      to: 'jane@example.com',
      token: '654321',
    });
  });

  it('routes email-change-requested events to the new inbox plus a notice to the old one', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        eventType: 'email-change-requested',
        payload: {
          email: 'new-jane@example.com',
          previousEmail: 'jane@example.com',
          token: '246810',
        },
      }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(enqueueEmailVerification).toHaveBeenCalledWith({
      to: 'new-jane@example.com',
      token: '246810',
    });
    expect(enqueueEmailChangeNotice).toHaveBeenCalledWith({
      to: 'jane@example.com',
      newEmail: 'new-jane@example.com',
    });
  });

  it('marks each dispatched event as processed after its handler succeeds', async () => {
    const first = makeEvent({ id: 'event-1' });
    const second = makeEvent({
      id: 'event-2',
      aggregateId: 'user-2',
      eventType: 'email-verification-requested',
      payload: { email: 'john@example.com', token: '111111' },
    });
    findMany.mockResolvedValue([first, second]);

    await poller.dispatchOutboxEvents();

    expect(update).toHaveBeenCalledTimes(2);
    // Credentials are dropped from the stored payload once dispatched.
    expect(update).toHaveBeenNthCalledWith(1, {
      where: { id: 'event-1' },
      data: {
        processedAt: expect.any(Date),
        payload: { email: 'jane@example.com' },
      },
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { id: 'event-2' },
      data: {
        processedAt: expect.any(Date),
        payload: { email: 'john@example.com' },
      },
    });
  });

  it('keeps a failing event unprocessed and still dispatches later events', async () => {
    const failing = makeEvent({ id: 'event-1' });
    const healthy = makeEvent({
      id: 'event-2',
      aggregateId: 'user-2',
      eventType: 'password-reset-requested',
      payload: { email: 'john@example.com', resetToken: 'abc123' },
    });
    findMany.mockResolvedValue([failing, healthy]);
    enqueueEmailVerification
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce(undefined);

    await poller.dispatchOutboxEvents();

    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).toMatchObject({
      outboxEventId: 'event-1',
      eventType: 'user-registered',
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'event-2' },
      data: {
        processedAt: expect.any(Date),
        payload: { email: 'john@example.com' },
      },
    });
  });

  it('marks unknown event types as processed and logs a warning instead of retrying forever', async () => {
    findMany.mockResolvedValue([
      makeEvent({ eventType: 'totally-unknown-event' }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(loggerWarn).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: {
        processedAt: expect.any(Date),
        payload: { email: 'jane@example.com' },
      },
    });
  });

  it('enqueues incident-escalated events for channel delivery', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        eventType: 'incident-escalated',
        aggregateType: 'incident',
        aggregateId: 'inc-1',
        payload: {
          incidentId: 'inc-1',
          monitorId: 'mon-1',
          step: 0,
          notifyChannelId: '11111111-1111-4111-8111-111111111111',
        },
      }),
    ]);

    await poller.dispatchOutboxEvents();

    expect(enqueueIncidentNotification).toHaveBeenCalledWith({
      incidentId: 'inc-1',
      channelId: '11111111-1111-4111-8111-111111111111',
      step: 0,
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { processedAt: expect.any(Date) },
    });
  });

  it('defers incident-escalated events while the monitor is flapping', async () => {
    findMany.mockResolvedValue([
      makeEvent({
        eventType: 'incident-escalated',
        aggregateType: 'incident',
        aggregateId: 'inc-1',
        payload: {
          incidentId: 'inc-1',
          monitorId: 'mon-1',
          step: 0,
          notifyChannelId: '11111111-1111-4111-8111-111111111111',
        },
      }),
    ]);
    flaps.isFlapping.mockResolvedValue(true);

    await poller.dispatchOutboxEvents();

    expect(flaps.isFlapping).toHaveBeenCalledWith('mon-1');
    expect(enqueueIncidentNotification).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('scrubSecrets', () => {
  it.each([
    ['user-registered', { email: 'a@x.io', verificationToken: '123456' }],
    ['password-reset-requested', { email: 'a@x.io', resetToken: 'abc' }],
    ['email-verification-requested', { email: 'a@x.io', token: '654321' }],
  ])('removes the credential from %s payloads', (_type, payload) => {
    expect(scrubSecrets(payload)).toEqual({ email: 'a@x.io' });
  });

  it('returns null when there is nothing to scrub, so the row is not rewritten', () => {
    expect(
      scrubSecrets({ incidentId: 'inc-1', notifyChannelId: 'ch-1', step: 0 }),
    ).toBeNull();
  });

  it('does not mutate the original payload', () => {
    const payload = { email: 'a@x.io', resetToken: 'abc' };
    scrubSecrets(payload);
    expect(payload.resetToken).toBe('abc');
  });
});
