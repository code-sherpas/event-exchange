import type { PublisherSubscription, SubscriberSubscription } from './subscriptions.js';
import { LONG_FAILURE_MS, STALE_INITIAL_COPY_MS } from './subscriptions.js';

/*
 * Whether this application's event exchange needs a person, and why. Decided by David on
 * 2026-12-11 (decisions 18 and 19 of ALEXANDRIA-684, as changed that day): an alert opens
 * in five situations, and each one clears itself when its condition does. The library
 * works out the situations from what it holds; an `AvailabilitySignal` (see `ports.ts`)
 * tells the outside world, once a minute, from the one instance that runs the runners.
 *
 * Retries, transient failures shorter than an hour and calls this application refused are
 * not situations: they are the system working.
 */

/** Which queue a situation is about. */
export type QueueReference =
  /** The delivery of one subscription, in its publisher. */
  | {
      readonly kind: 'delivery';
      readonly subscriptionId: string;
      readonly subscriber: string;
    }
  /** The processing of one subscription's inbox, in its subscriber. */
  | {
      readonly kind: 'processing';
      readonly subscriptionId: string;
      readonly publisher: string;
    }
  /** Subscribing to a publisher at start, before there is a subscription to name. */
  | { readonly kind: 'subscribing'; readonly publisher: string };

export type AvailabilitySituation =
  /** A queue stopped after a permanent failure; it clears once it is resumed and moves. */
  | {
      readonly kind: 'queue-stopped';
      readonly queue: QueueReference & { readonly kind: 'delivery' | 'processing' };
      readonly since: Date;
      readonly lastError: string;
    }
  /** A queue that has been failing for an hour or more; it clears once it recovers. */
  | {
      readonly kind: 'failing-for-an-hour';
      readonly queue: QueueReference;
      readonly since: Date;
      readonly lastError: string;
    }
  /** This application's credentials were refused calling `towards`; it clears once a call there succeeds. */
  | {
      readonly kind: 'credentials-rejected';
      readonly towards: string;
      readonly since: Date;
      readonly lastError: string;
    }
  /** The publisher refused the subscription this application declares; it clears once it is accepted. */
  | {
      readonly kind: 'subscription-refused';
      readonly publisher: string;
      readonly since: Date;
      readonly lastError: string;
    }
  /** A subscriber has been in initial copy for 24 hours; it clears once it activates. */
  | {
      readonly kind: 'initial-copy-stuck';
      readonly subscriptionId: string;
      readonly subscriber: string;
      readonly since: Date;
    }
  /** Asked for from the command line, to see that alerts arrive; never worked out from state. */
  | { readonly kind: 'test-alert'; readonly requestedAt: Date };

export type Availability =
  | { readonly kind: 'available'; readonly application: string }
  | {
      readonly kind: 'unavailable';
      readonly application: string;
      /** Never empty. */
      readonly situations: readonly [AvailabilitySituation, ...AvailabilitySituation[]];
    };

/** Builds the availability from every situation found: available when there is none. */
export function availabilityOf(
  application: string,
  situations: readonly AvailabilitySituation[],
): Availability {
  const [first, ...rest] = situations;
  return first === undefined
    ? { kind: 'available', application }
    : { kind: 'unavailable', application, situations: [first, ...rest] };
}

function hasLastedAnHour(since: Date, now: Date): boolean {
  return now.getTime() - since.getTime() >= LONG_FAILURE_MS;
}

/** The situations of one subscription, in its publisher. */
export function publisherSituations(
  subscription: PublisherSubscription,
  now: Date,
): readonly AvailabilitySituation[] {
  const delivery = {
    kind: 'delivery' as const,
    subscriptionId: subscription.id,
    subscriber: subscription.subscriber,
  };
  switch (subscription.status.kind) {
    case 'initial-copy':
      return now.getTime() - subscription.createdAt.getTime() >= STALE_INITIAL_COPY_MS
        ? [
            {
              kind: 'initial-copy-stuck',
              subscriptionId: subscription.id,
              subscriber: subscription.subscriber,
              since: subscription.createdAt,
            },
          ]
        : [];
    case 'active': {
      const { health } = subscription.status;
      switch (health.kind) {
        case 'healthy':
          return [];
        case 'retrying':
          return hasLastedAnHour(health.failingSince, now)
            ? [
                {
                  kind: 'failing-for-an-hour',
                  queue: delivery,
                  since: health.failingSince,
                  lastError: health.lastError,
                },
              ]
            : [];
      }
    }
    case 'stopped':
      return [
        {
          kind: 'queue-stopped',
          queue: delivery,
          since: subscription.status.stoppedAt,
          lastError: subscription.status.lastError,
        },
      ];
  }
}

/** The situations of one subscription's inbox, in its subscriber. */
export function subscriberSituations(
  subscription: SubscriberSubscription,
  now: Date,
): readonly AvailabilitySituation[] {
  const processing = {
    kind: 'processing' as const,
    subscriptionId: subscription.id,
    publisher: subscription.publisher,
  };
  switch (subscription.processing.kind) {
    case 'running': {
      const { health } = subscription.processing;
      switch (health.kind) {
        case 'healthy':
          return [];
        case 'retrying':
          return hasLastedAnHour(health.failingSince, now)
            ? [
                {
                  kind: 'failing-for-an-hour',
                  queue: processing,
                  since: health.failingSince,
                  lastError: health.lastError,
                },
              ]
            : [];
      }
    }
    case 'stopped':
      return [
        {
          kind: 'queue-stopped',
          queue: processing,
          since: subscription.processing.stoppedAt,
          lastError: subscription.processing.lastError,
        },
      ];
  }
}

/** The credentials this application presented to another one and were refused, by that one's name. */
export class CredentialRejections {
  readonly #rejected = new Map<string, { readonly since: Date; readonly lastError: string }>();

  rejected(towards: string, lastError: string, now: Date): void {
    const since = this.#rejected.get(towards)?.since ?? now;
    this.#rejected.set(towards, { since, lastError });
  }

  succeeded(towards: string): void {
    this.#rejected.delete(towards);
  }

  situations(): readonly AvailabilitySituation[] {
    return [...this.#rejected].map(([towards, { since, lastError }]) => ({
      kind: 'credentials-rejected',
      towards,
      since,
      lastError,
    }));
  }
}
