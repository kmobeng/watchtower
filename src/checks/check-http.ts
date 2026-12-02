import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

export type CheckErrorKind =
  'timeout' | 'connection_refused' | 'dns' | 'network' | 'blocked_target';

export type CheckMethod = 'GET' | 'HEAD' | 'POST';

export interface HttpCheckResult {
  statusCode: number | null;
  responseTimeMs: number;
  timedOut: boolean;
  error: CheckErrorKind | null;
}

export interface HttpCheckOptions {
  /**
   * Probe loopback, private, link-local and other internal addresses. Off by
   * default: monitor URLs are user input, and the checker runs inside the
   * deployment's network. Enable only for local development and tests.
   */
  allowPrivateTargets?: boolean;
  /** Resolves a hostname to every address it maps to. Injectable for tests. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export const MAX_REDIRECTS = 5;

/**
 * Address ranges a user-supplied monitor must never reach: they belong to the
 * checker's own host and network (databases, Redis, cloud metadata at
 * 169.254.169.254, admin panels), not to the public internet.
 */
const BLOCKED_RANGES = (() => {
  const list = new BlockList();
  const v4: [string, number][] = [
    ['0.0.0.0', 8], // "this" network
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, cloud metadata
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, broadcast
  ];
  const v6: [string, number][] = [
    ['::', 128], // unspecified
    ['::1', 128], // loopback
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['ff00::', 8], // multicast
  ];
  for (const [address, prefix] of v4) list.addSubnet(address, prefix, 'ipv4');
  for (const [address, prefix] of v6) list.addSubnet(address, prefix, 'ipv6');
  return list;
})();

export function isBlockedAddress(address: string): boolean {
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) reaches the IPv4 host, so judge it as one.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isBlockedAddress(mapped[1]);

  const family = isIP(address);
  if (family === 4) return BLOCKED_RANGES.check(address, 'ipv4');
  if (family === 6) return BLOCKED_RANGES.check(address, 'ipv6');
  // Not an IP at all: refuse rather than guess.
  return true;
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

class BlockedTargetError extends Error {}

/**
 * Rejects URLs whose host is, or resolves to, an internal address. Every
 * resolved address is checked, so a hostname cannot hide one private record
 * among public ones.
 *
 * This closes direct and redirect-based SSRF. It does not close DNS
 * rebinding (a record that changes between this lookup and fetch's own); that
 * needs a pinned-address dispatcher or an egress firewall.
 */
async function assertPublicTarget(
  url: URL,
  resolveHost: (hostname: string) => Promise<string[]>,
): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedTargetError(`Protocol ${url.protocol} is not allowed`);
  }

  // URL keeps IPv6 literals bracketed.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const addresses = isIP(host) ? [host] : await resolveHost(host);

  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new BlockedTargetError(`${host} resolves to a non-public address`);
  }
}

/**
 * Sends one request, following up to MAX_REDIRECTS redirects. HTTP-level
 * outcomes (5xx, timeouts, refused connections, DNS failures, blocked
 * targets) are returned as data, never thrown; only unexpected failures
 * propagate.
 *
 * Redirects are followed by hand so each hop is re-validated: with automatic
 * following, a public URL could 302 to http://169.254.169.254/ and the
 * checker would go there.
 */
export async function runHttpCheck(
  url: string,
  timeoutMs: number,
  method: CheckMethod = 'GET',
  options: HttpCheckOptions = {},
): Promise<HttpCheckResult> {
  const allowPrivate = options.allowPrivateTargets ?? false;
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const startedAt = Date.now();
  // One budget for the whole chain, DNS lookups included.
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    let target = new URL(url);
    let currentMethod: CheckMethod = method;

    for (let hop = 0; ; hop += 1) {
      if (!allowPrivate) {
        await raceAbort(assertPublicTarget(target, resolveHost), signal);
      }

      const response = await fetch(target.toString(), {
        method: currentMethod,
        redirect: 'manual',
        signal,
      });
      const statusCode = response.status;
      await response.body?.cancel().catch(() => undefined);

      const location = isRedirect(statusCode)
        ? response.headers?.get('location')
        : null;

      if (!location || hop >= MAX_REDIRECTS) {
        return {
          statusCode,
          responseTimeMs: Date.now() - startedAt,
          timedOut: false,
          error: null,
        };
      }

      target = new URL(location, target);
      // Browsers and fetch's own follow mode turn these into GET.
      if (
        statusCode === 303 ||
        ((statusCode === 301 || statusCode === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
      }
    }
  } catch (error) {
    const responseTimeMs = Date.now() - startedAt;

    if (error instanceof BlockedTargetError) {
      return {
        statusCode: null,
        responseTimeMs,
        timedOut: false,
        error: 'blocked_target',
      };
    }

    if (
      error instanceof Error &&
      (error.name === 'AbortError' || error.name === 'TimeoutError')
    ) {
      return {
        statusCode: null,
        responseTimeMs,
        timedOut: true,
        error: 'timeout',
      };
    }

    return {
      statusCode: null,
      responseTimeMs,
      timedOut: false,
      error: classifyNetworkError(error),
    };
  }
}

function isRedirect(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

/** dns.lookup cannot be cancelled, so stop waiting on it when time is up. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  // AbortSignal.timeout's reason is a DOMException named TimeoutError, which
  // runHttpCheck maps to a timeout result.
  const abortReason = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('The operation timed out'), {
          name: 'TimeoutError',
        });

  if (signal.aborted) return Promise.reject(abortReason());

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function classifyNetworkError(error: unknown): CheckErrorKind {
  // Walk the cause chain to find a code or message we recognize. This is
  // a best-effort heuristic; the error may be wrapped in multiple layers of
  // library-specific types, and we don't want to depend on any particular
  // library's error type.
  for (
    let current: unknown = error;
    current !== null && current !== undefined;
    current =
      typeof current === 'object' && 'cause' in current
        ? current.cause
        : undefined
  ) {
    const code =
      typeof current === 'object' && 'code' in current
        ? String(current.code)
        : '';
    const message =
      current instanceof Error ? current.message : safeStringify(current);

    if (code === 'ECONNREFUSED' || /refused/i.test(message)) {
      return 'connection_refused';
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /dns/i.test(message)) {
      return 'dns';
    }
    if (/timeout/i.test(message)) {
      return 'timeout';
    }
  }
  return 'network';
}

/** JSON.stringify throws on cycles; a classifier must never throw. */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}
