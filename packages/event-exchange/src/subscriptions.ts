/*
 * The subscription as each side keeps it, and the retry policy both queues follow.
 * The transition tables these types implement are in docs/state-model.md.
 */

/** How a queue that is still being retried is doing. */
export type QueueHealth =
  | { readonly kind: 'healthy' }
  | {
      readonly kind: 'retrying';
      readonly failingSince: Date;
      readonly nextAttemptAt: Date;
      readonly transientFailures: number;
      readonly permanentFailures: number;
      readonly lastError: string;
      /** Whether the hour without recovering has already been reported. */
      readonly longFailureReported: boolean;
    };

export type PublisherSubscriptionStatus =
  | { readonly kind: 'initial-copy'; readonly staleReported: boolean }
  | { readonly kind: 'active'; readonly health: QueueHealth }
  | { readonly kind: 'stopped'; readonly stoppedAt: Date; readonly lastError: string };

/** A subscription as its publisher keeps it. */
export interface PublisherSubscription {
  readonly id: string;
  readonly subscriber: string;
  readonly types: readonly string[];
  readonly deliveryUrl: string;
  /** The log position when it was registered: delivery starts after it. */
  readonly registeredAtPosition: number;
  /** Everything up to this position has been accepted by the subscriber. */
  readonly acceptedUpTo: number;
  readonly createdAt: Date;
  /** Grows with every save, so two writers never overwrite each other. */
  readonly revision: number;
  readonly status: PublisherSubscriptionStatus;
}

export type ProcessingStatus =
  | { readonly kind: 'running'; readonly health: QueueHealth }
  | { readonly kind: 'stopped'; readonly stoppedAt: Date; readonly lastError: string };

/** A subscription as its subscriber keeps it. */
export interface SubscriberSubscription {
  readonly id: string;
  readonly publisher: string;
  readonly types: readonly string[];
  /** The greatest position received. This mark is never deleted, so a repeat is recognised. */
  readonly lastReceivedPosition: number;
  readonly revision: number;
  readonly processing: ProcessingStatus;
}

export type FailureClass = 'transient' | 'permanent';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** Transient failures wait 1 s, 2 s, 4 s… up to an hour, and are retried without end. */
export const TRANSIENT_FIRST_WAIT_MS = SECOND;
export const TRANSIENT_MAX_WAIT_MS = HOUR;
/** Permanent failures are retried five times in about thirty minutes, then the queue stops. */
export const PERMANENT_WAITS_MS: readonly number[] = [
  1 * MINUTE,
  2 * MINUTE,
  5 * MINUTE,
  10 * MINUTE,
  12 * MINUTE,
];
/** A queue failing for this long is reported (and, from increment 4 on, alerts). */
export const LONG_FAILURE_MS = HOUR;
/** A subscription in initial copy for this long is reported. */
export const STALE_INITIAL_COPY_MS = 24 * HOUR;

export type AfterFailure =
  | { readonly kind: 'retry'; readonly health: QueueHealth & { readonly kind: 'retrying' } }
  | { readonly kind: 'stop'; readonly lastError: string };

/** How long to wait after the `failures`-th transient failure in a row. */
export function transientWait(failures: number): number {
  return Math.min(TRANSIENT_FIRST_WAIT_MS * 2 ** Math.max(0, failures - 1), TRANSIENT_MAX_WAIT_MS);
}

/** What a queue does after one more failure. */
export function afterFailure(
  health: QueueHealth,
  failure: { readonly class: FailureClass; readonly message: string },
  now: Date,
): AfterFailure {
  const previous =
    health.kind === 'retrying'
      ? health
      : {
          failingSince: now,
          transientFailures: 0,
          permanentFailures: 0,
          longFailureReported: false,
        };
  switch (failure.class) {
    case 'transient': {
      const transientFailures = previous.transientFailures + 1;
      return {
        kind: 'retry',
        health: {
          kind: 'retrying',
          failingSince: previous.failingSince,
          transientFailures,
          permanentFailures: previous.permanentFailures,
          nextAttemptAt: new Date(now.getTime() + transientWait(transientFailures)),
          lastError: failure.message,
          longFailureReported: previous.longFailureReported,
        },
      };
    }
    case 'permanent': {
      const permanentFailures = previous.permanentFailures + 1;
      const wait = PERMANENT_WAITS_MS[permanentFailures - 1];
      if (wait === undefined) return { kind: 'stop', lastError: failure.message };
      return {
        kind: 'retry',
        health: {
          kind: 'retrying',
          failingSince: previous.failingSince,
          transientFailures: previous.transientFailures,
          permanentFailures,
          nextAttemptAt: new Date(now.getTime() + wait),
          lastError: failure.message,
          longFailureReported: previous.longFailureReported,
        },
      };
    }
  }
}

export function isDue(health: QueueHealth, now: Date): boolean {
  switch (health.kind) {
    case 'healthy':
      return true;
    case 'retrying':
      return health.nextAttemptAt.getTime() <= now.getTime();
  }
}

/** True once a queue has failed for an hour and nobody has been told yet. */
export function longFailureDue(health: QueueHealth, now: Date): boolean {
  switch (health.kind) {
    case 'healthy':
      return false;
    case 'retrying':
      return (
        !health.longFailureReported &&
        now.getTime() - health.failingSince.getTime() >= LONG_FAILURE_MS
      );
  }
}

export function markLongFailureReported(health: QueueHealth): QueueHealth {
  switch (health.kind) {
    case 'healthy':
      return health;
    case 'retrying':
      return { ...health, longFailureReported: true };
  }
}
