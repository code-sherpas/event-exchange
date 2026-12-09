import { errAsync, okAsync } from 'neverthrow';
import type {
  CallerIdentifier,
  Clock,
  CredentialProvider,
  FailureOrigin,
  FailureReporter,
  ReportedFailure,
} from '../ports.js';
import type { RequestHandler } from '../http/server.js';

export {
  MemoryLeaseStore,
  MemoryPublisherStore,
  MemorySubscriberStore,
  MemoryTransaction,
  Outage,
} from './memory-stores.js';

/** A clock that moves only when told to. */
export class ManualClock implements Clock {
  constructor(private current: Date = new Date('2026-12-08T10:00:00.000Z')) {}
  now(): Date {
    return new Date(this.current.getTime());
  }
  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}

/** Keeps what the library reported, so a test can read it. */
export class RecordingReporter implements FailureReporter {
  readonly reported: ReportedFailure[] = [];
  /** The origin handed with each report, in the same order: `undefined` when there was none. */
  readonly origins: (FailureOrigin | undefined)[] = [];
  report(failure: ReportedFailure, origin?: FailureOrigin): void {
    this.reported.push(failure);
    this.origins.push(origin);
  }
  kinds(): readonly ReportedFailure['kind'][] {
    return this.reported.map((failure) => failure.kind);
  }
}

/**
 * Credentials for tests, with no identity provider: `Bearer test-application <name>`.
 * Never use them outside tests; {@link testCallerIdentifier} accepts anyone who knows the format.
 */
export function testCredentials(application: string): CredentialProvider {
  return {
    authorizationFor: () => okAsync(`Bearer test-application ${application}`),
    forget: () => okAsync(undefined),
  };
}

/** Identifies callers that present {@link testCredentials}, among the applications it knows. */
export function testCallerIdentifier(knownApplications: readonly string[]): CallerIdentifier {
  return {
    identify(authorization) {
      if (authorization === undefined)
        return errAsync({
          kind: 'rejected',
          reason: 'missing-credentials',
          message: 'no Authorization header',
        });
      const match = /^Bearer test-application ([a-z0-9-]+)$/.exec(authorization);
      if (match?.[1] === undefined)
        return errAsync({
          kind: 'rejected',
          reason: 'malformed-token',
          message: 'not a test credential',
        });
      if (!knownApplications.includes(match[1]))
        return errAsync({
          kind: 'rejected',
          reason: 'unknown-application',
          message: `${match[1]} is not known`,
        });
      return okAsync(match[1]);
    },
  };
}

/**
 * A network in memory: `fetch` reaches the request handler registered for a base URL,
 * without sockets. An application can be taken down and brought back.
 */
export class InMemoryNetwork {
  private readonly applications = new Map<string, { handler: RequestHandler; up: boolean }>();
  /** Every request that crossed it, for tests that count calls. */
  readonly requests: Array<{ readonly method: string; readonly url: string }> = [];

  register(baseUrl: string, handler: RequestHandler): void {
    this.applications.set(new URL(baseUrl).origin, { handler, up: true });
  }

  takeDown(baseUrl: string): void {
    const application = this.applications.get(new URL(baseUrl).origin);
    if (application !== undefined) application.up = false;
  }

  bringUp(baseUrl: string): void {
    const application = this.applications.get(new URL(baseUrl).origin);
    if (application !== undefined) application.up = true;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    this.requests.push({ method: request.method, url: request.url });
    const application = this.applications.get(new URL(request.url).origin);
    if (application === undefined || !application.up)
      throw new TypeError('fetch failed: connection refused');
    return application.handler(request);
  };
}
