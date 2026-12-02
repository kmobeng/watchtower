import { isBlockedAddress, runHttpCheck } from './check-http';

// Hermetic: never touch real DNS from unit tests.
const PUBLIC = { resolveHost: () => Promise.resolve(['93.184.216.34']) };
// The checker refuses loopback by default; these cases test error mapping.
const LOCAL = { allowPrivateTargets: true };

describe('runHttpCheck', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('records status and response time on success', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      status: 200,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    } as never);

    const result = await runHttpCheck(
      'https://example.com/health',
      10000,
      'GET',
      PUBLIC,
    );

    expect(result).toMatchObject({
      statusCode: 200,
      timedOut: false,
      error: null,
    });
    expect(result.responseTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('maps aborts to timeouts with no status code', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    jest.spyOn(global, 'fetch').mockRejectedValue(abortError);

    const result = await runHttpCheck(
      'https://example.com/health',
      1000,
      'GET',
      PUBLIC,
    );

    expect(result).toMatchObject({
      statusCode: null,
      timedOut: true,
      error: 'timeout',
    });
  });

  it('maps refused connections without throwing', async () => {
    const refused = new Error('connect ECONNREFUSED 127.0.0.1:9') as Error & {
      code: string;
    };
    refused.code = 'ECONNREFUSED';
    jest.spyOn(global, 'fetch').mockRejectedValue(refused);

    const result = await runHttpCheck('http://127.0.0.1:9', 5000, 'GET', LOCAL);

    expect(result).toMatchObject({
      statusCode: null,
      timedOut: false,
      error: 'connection_refused',
    });
  });

  it('finds undici-style failures nested in cause', async () => {
    const syscallFailure = new Error(
      'connect ECONNREFUSED 127.0.0.1:9',
    ) as Error & { code: string };
    syscallFailure.code = 'ECONNREFUSED';
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(
        new TypeError('fetch failed', { cause: syscallFailure }),
      );

    const result = await runHttpCheck('http://127.0.0.1:9', 5000, 'GET', LOCAL);

    expect(result).toMatchObject({
      statusCode: null,
      timedOut: false,
      error: 'connection_refused',
    });
  });

  it('records 5xx as data, not as a throw', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      status: 503,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    } as never);

    const result = await runHttpCheck(
      'https://example.com/health',
      10000,
      'GET',
      PUBLIC,
    );

    expect(result.statusCode).toBe(503);
    expect(result.error).toBeNull();
  });

  it('uses the monitor method and defaults to GET', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      status: 200,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    } as never);

    await runHttpCheck('https://example.com/health', 10000, 'GET', PUBLIC);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://example.com/health',
      expect.objectContaining({ method: 'GET' }),
    );

    await runHttpCheck('https://example.com/health', 10000, 'HEAD', PUBLIC);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://example.com/health',
      expect.objectContaining({ method: 'HEAD' }),
    );
  });
});

describe('runHttpCheck SSRF guard', () => {
  const ok = () =>
    ({
      status: 200,
      headers: new Headers(),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as never;

  const redirectTo = (location: string, status = 302) =>
    ({
      status,
      headers: new Headers({ location }),
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as never;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    'http://127.0.0.1:6379',
    'http://localhost:5432',
    'http://10.0.0.5/admin',
    'http://192.168.1.1',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:3000',
    'http://[::ffff:127.0.0.1]/',
  ])('refuses internal target %s without sending a request', async (url) => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const resolveHost = jest.fn((host: string) =>
      Promise.resolve(host === 'localhost' ? ['127.0.0.1'] : ['93.184.216.34']),
    );

    const result = await runHttpCheck(url, 5000, 'GET', { resolveHost });

    expect(result).toMatchObject({
      statusCode: null,
      timedOut: false,
      error: 'blocked_target',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a hostname when any resolved address is internal', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');

    const result = await runHttpCheck('https://sneaky.example', 5000, 'GET', {
      resolveHost: () => Promise.resolve(['93.184.216.34', '10.0.0.1']),
    });

    expect(result.error).toBe('blocked_target');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a redirect that points into the internal network', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        redirectTo('http://169.254.169.254/latest/meta-data/'),
      );

    const result = await runHttpCheck(
      'https://example.com/',
      5000,
      'GET',
      PUBLIC,
    );

    expect(result.error).toBe('blocked_target');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('follows public redirects and reports the final status', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(redirectTo('/moved', 301))
      .mockResolvedValueOnce(ok());

    const result = await runHttpCheck(
      'https://example.com/old',
      5000,
      'GET',
      PUBLIC,
    );

    expect(result).toMatchObject({ statusCode: 200, error: null });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://example.com/moved',
      expect.anything(),
    );
  });

  it('switches POST to GET on a 303', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(redirectTo('/done', 303))
      .mockResolvedValueOnce(ok());

    await runHttpCheck('https://example.com/form', 5000, 'POST', PUBLIC);

    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://example.com/done',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('stops after the redirect limit and reports the last status', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(redirectTo('/loop')));

    const result = await runHttpCheck(
      'https://example.com/loop',
      5000,
      'GET',
      PUBLIC,
    );

    expect(result.statusCode).toBe(302);
    expect(global.fetch).toHaveBeenCalledTimes(6);
  });

  it('allows internal targets only when explicitly enabled', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok());

    const result = await runHttpCheck(
      'http://127.0.0.1:8080',
      5000,
      'GET',
      LOCAL,
    );

    expect(result).toMatchObject({ statusCode: 200, error: null });
  });

  it('classifies public and internal addresses', () => {
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
    expect(isBlockedAddress('172.31.255.255')).toBe(true);
    expect(isBlockedAddress('172.32.0.1')).toBe(false);
    expect(isBlockedAddress('100.64.0.1')).toBe(true);
    expect(isBlockedAddress('fd12:3456::1')).toBe(true);
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});
