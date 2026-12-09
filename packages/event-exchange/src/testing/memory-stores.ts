import { ResultAsync, errAsync, okAsync } from 'neverthrow';
import type { LoggedEvent } from '../events.js';
import type {
  DiscardedEvent,
  DiscardedInbox,
  EventToAppend,
  InboxSummary,
  LeaseStore,
  PublisherStore,
  SaveOutcome,
  StoreFailure,
  SubscriberStore,
} from '../ports.js';
import type { PublisherSubscription, SubscriberSubscription } from '../subscriptions.js';

/**
 * In-memory implementations of the storage interfaces, for the library's own tests and
 * for an application's unit tests. They keep the semantics the Postgres ones have —
 * transactions that commit or roll back, positions that may leave gaps — but nothing
 * about concurrency between processes.
 */

function byPosition(a: LoggedEvent, b: LoggedEvent): number {
  return a.position - b.position;
}

function toDiscardedEvent(event: LoggedEvent): DiscardedEvent {
  return {
    publisher: event.source,
    type: event.type,
    id: event.id,
    subject: event.subject,
    position: event.position,
  };
}

/** A transaction: what it would write is applied only when it commits. */
export class MemoryTransaction {
  private readonly onCommit: Array<() => void> = [];
  /** Applies `write` when the transaction commits; nothing happens if it rolls back. */
  afterCommit(write: () => void): void {
    this.onCommit.push(write);
  }
  commit(): void {
    for (const write of this.onCommit) write();
  }
}

/** Makes every operation of a store fail, as a database that went away would. */
export class Outage {
  private down = false;
  private cause: unknown = new Error('the database is unavailable');
  /** From now on every operation fails, with `cause` as what the database threw when given. */
  start(cause?: unknown): void {
    this.down = true;
    if (cause !== undefined) this.cause = cause;
  }
  end(): void {
    this.down = false;
  }
  guard<T>(operation: string, work: () => T): ResultAsync<T, StoreFailure> {
    return this.down
      ? errAsync({ kind: 'store-failure', operation, cause: this.cause })
      : okAsync(work());
  }
}

function inMemoryTransaction<T, E>(
  outage: Outage,
  work: (transaction: MemoryTransaction) => ResultAsync<T, E>,
): ResultAsync<T, E | StoreFailure> {
  return outage
    .guard('begin a transaction', () => new MemoryTransaction())
    .andThen((transaction) =>
      work(transaction).andThen((value) =>
        outage.guard('commit', () => {
          transaction.commit();
          return value;
        }),
      ),
    );
}

export class MemoryPublisherStore implements PublisherStore<MemoryTransaction> {
  readonly outage = new Outage();
  readonly log: LoggedEvent[] = [];
  readonly subscriptions = new Map<string, PublisherSubscription>();
  private lastPosition = 0;

  /** Runs `work` in a transaction of this store, the way an application wraps its operation. */
  transaction<T, E>(
    work: (transaction: MemoryTransaction) => ResultAsync<T, E>,
  ): ResultAsync<T, E | StoreFailure> {
    return inMemoryTransaction(this.outage, work);
  }

  appendEvents(transaction: MemoryTransaction, events: readonly EventToAppend[]) {
    return this.outage.guard('append events', () => {
      // Positions are taken when appending, so a transaction that rolls back leaves a gap.
      const logged = events.map((event) => ({ ...event, position: ++this.lastPosition }));
      transaction.afterCommit(() => this.log.push(...logged));
      return logged;
    });
  }

  highestPosition() {
    return this.outage.guard('read the highest position', () =>
      this.log.reduce((highest, event) => Math.max(highest, event.position), 0),
    );
  }

  readEventsAfter(position: number, types: readonly string[], limit: number) {
    return this.outage.guard('read events', () =>
      this.log
        .filter((event) => event.position > position && types.includes(event.type))
        .sort((a, b) => a.position - b.position)
        .slice(0, limit),
    );
  }

  countEventsAfter(position: number, types: readonly string[]) {
    return this.outage.guard('count events', () => {
      const pending = this.log.filter(
        (event) => event.position > position && types.includes(event.type),
      );
      const oldest = pending.reduce<Date | undefined>(
        (earliest, event) =>
          earliest === undefined || event.time < earliest ? event.time : earliest,
        undefined,
      );
      return { count: pending.length, oldest };
    });
  }

  deleteDeliveredEventsRecordedBefore(cutoff: Date) {
    return this.outage.guard('delete delivered events', () => {
      const subscriptions = [...this.subscriptions.values()];
      const deletable = (event: LoggedEvent) =>
        event.time.getTime() < cutoff.getTime() &&
        subscriptions.every(
          (subscription) =>
            !subscription.types.includes(event.type) || subscription.acceptedUpTo >= event.position,
        );
      const before = this.log.length;
      const kept = this.log.filter((event) => !deletable(event));
      this.log.splice(0, this.log.length, ...kept);
      return before - kept.length;
    });
  }

  findSubscriptionById(id: string) {
    return this.outage.guard('find a subscription', () => this.subscriptions.get(id));
  }

  findSubscriptionBySubscriber(subscriber: string) {
    return this.outage.guard('find a subscription', () =>
      [...this.subscriptions.values()].find(
        (subscription) => subscription.subscriber === subscriber,
      ),
    );
  }

  listSubscriptions() {
    return this.outage.guard('list subscriptions', () => [...this.subscriptions.values()]);
  }

  insertSubscription(subscription: PublisherSubscription) {
    return this.outage.guard('insert a subscription', () => {
      const taken = [...this.subscriptions.values()].some(
        (other) => other.subscriber === subscription.subscriber,
      );
      if (taken) return 'subscriber-already-subscribed' as const;
      this.subscriptions.set(subscription.id, subscription);
      return 'inserted' as const;
    });
  }

  saveSubscription(subscription: PublisherSubscription) {
    return this.outage.guard('save a subscription', (): SaveOutcome => {
      const stored = this.subscriptions.get(subscription.id);
      if (stored === undefined) return 'not-found';
      if (stored.revision !== subscription.revision - 1) return 'changed-meanwhile';
      this.subscriptions.set(subscription.id, subscription);
      return 'saved';
    });
  }

  deleteSubscription(id: string) {
    return this.outage.guard('delete a subscription', () =>
      this.subscriptions.delete(id) ? ('deleted' as const) : ('not-found' as const),
    );
  }
}

export class MemorySubscriberStore implements SubscriberStore<MemoryTransaction> {
  readonly outage = new Outage();
  readonly subscriptions = new Map<string, SubscriberSubscription>();
  readonly inboxes = new Map<string, LoggedEvent[]>();

  transaction<T, E>(
    work: (transaction: MemoryTransaction) => ResultAsync<T, E>,
  ): ResultAsync<T, E | StoreFailure> {
    return inMemoryTransaction(this.outage, work);
  }

  findSubscriptionByPublisher(publisher: string) {
    return this.outage.guard('find a subscription', () =>
      [...this.subscriptions.values()].find((subscription) => subscription.publisher === publisher),
    );
  }

  findSubscriptionById(id: string) {
    return this.outage.guard('find a subscription', () => this.subscriptions.get(id));
  }

  listSubscriptions() {
    return this.outage.guard('list subscriptions', () => [...this.subscriptions.values()]);
  }

  replaceSubscription(subscription: SubscriberSubscription, namedAtMost: number) {
    return this.outage.guard(
      'replace a subscription',
      ():
        | { readonly kind: 'inserted' }
        | {
            readonly kind: 'replaced';
            readonly replacedId: string;
            readonly discarded: DiscardedInbox;
          } => {
        const replaced = [...this.subscriptions.values()].find(
          (existing) => existing.publisher === subscription.publisher,
        );
        if (replaced === undefined) {
          this.subscriptions.set(subscription.id, subscription);
          this.inboxes.set(subscription.id, []);
          return { kind: 'inserted' };
        }
        const discarded = this.removeWithInbox(replaced.id, namedAtMost);
        this.subscriptions.set(subscription.id, subscription);
        this.inboxes.set(subscription.id, []);
        return { kind: 'replaced', replacedId: replaced.id, discarded };
      },
    );
  }

  /** Deletes the subscription and its inbox: how many it held, and the first in order of position. */
  private removeWithInbox(id: string, namedAtMost: number): DiscardedInbox {
    const inbox = this.inboxes.get(id) ?? [];
    this.inboxes.delete(id);
    this.subscriptions.delete(id);
    return {
      count: inbox.length,
      first: [...inbox].sort(byPosition).slice(0, namedAtMost).map(toDiscardedEvent),
    };
  }

  saveSubscription(subscription: SubscriberSubscription) {
    return this.outage.guard('save a subscription', (): SaveOutcome => {
      const stored = this.subscriptions.get(subscription.id);
      if (stored === undefined) return 'not-found';
      if (stored.revision !== subscription.revision - 1) return 'changed-meanwhile';
      // The receiving mark moves only with what is received, never with a save.
      this.subscriptions.set(subscription.id, {
        ...subscription,
        lastReceivedPosition: stored.lastReceivedPosition,
      });
      return 'saved';
    });
  }

  deleteSubscription(id: string, namedAtMost: number) {
    return this.outage.guard(
      'delete a subscription',
      ():
        | { readonly kind: 'deleted'; readonly discarded: DiscardedInbox }
        | { readonly kind: 'not-found' } =>
        this.subscriptions.has(id)
          ? { kind: 'deleted', discarded: this.removeWithInbox(id, namedAtMost) }
          : { kind: 'not-found' },
    );
  }

  receiveEvents(subscriptionId: string, events: readonly LoggedEvent[]) {
    return this.outage.guard('receive events', () => {
      const subscription = this.subscriptions.get(subscriptionId);
      if (subscription === undefined) return { kind: 'unknown-subscription' as const };
      const inbox = this.inboxes.get(subscriptionId) ?? [];
      const fresh = events.filter((event) => event.position > subscription.lastReceivedPosition);
      inbox.push(...fresh);
      this.inboxes.set(subscriptionId, inbox);
      const acceptedUpTo = events.reduce(
        (highest, event) => Math.max(highest, event.position),
        subscription.lastReceivedPosition,
      );
      this.subscriptions.set(subscriptionId, {
        ...subscription,
        lastReceivedPosition: acceptedUpTo,
      });
      return { kind: 'received' as const, acceptedUpTo };
    });
  }

  oldestInboxEvent(_transaction: MemoryTransaction, subscriptionId: string) {
    return this.outage.guard(
      'read the inbox',
      () =>
        [...(this.inboxes.get(subscriptionId) ?? [])].sort((a, b) => a.position - b.position)[0],
    );
  }

  deleteInboxEvent(transaction: MemoryTransaction, subscriptionId: string, position: number) {
    return this.outage.guard('delete from the inbox', () => {
      transaction.afterCommit(() => {
        const inbox = this.inboxes.get(subscriptionId) ?? [];
        this.inboxes.set(
          subscriptionId,
          inbox.filter((event) => event.position !== position),
        );
      });
    });
  }

  inboxSummary(subscriptionId: string) {
    return this.outage.guard('summarise the inbox', (): InboxSummary => {
      const inbox = this.inboxes.get(subscriptionId) ?? [];
      const oldest = [...inbox].sort((a, b) => a.position - b.position)[0];
      return { count: inbox.length, oldest: oldest?.time };
    });
  }
}

export class MemoryLeaseStore implements LeaseStore {
  readonly outage = new Outage();
  readonly leases = new Map<string, { holder: string; until: Date }>();
  readonly jobs = new Map<string, Date>();

  acquire(name: string, holder: string, until: Date, now: Date) {
    return this.outage.guard('acquire the lease', () => {
      const current = this.leases.get(name);
      if (
        current !== undefined &&
        current.holder !== holder &&
        current.until.getTime() > now.getTime()
      )
        return false;
      this.leases.set(name, { holder, until });
      return true;
    });
  }

  release(name: string, holder: string) {
    return this.outage.guard('release the lease', () => {
      if (this.leases.get(name)?.holder === holder) this.leases.delete(name);
    });
  }

  claimPeriodicJob(name: string, now: Date, notRunSince: Date) {
    return this.outage.guard('claim a periodic job', () => {
      const last = this.jobs.get(name);
      if (last !== undefined && last.getTime() > notRunSince.getTime()) return false;
      this.jobs.set(name, now);
      return true;
    });
  }
}
