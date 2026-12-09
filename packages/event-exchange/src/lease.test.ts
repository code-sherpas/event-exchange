import { describe, expect, it } from 'vitest';
import { okAsync } from 'neverthrow';
import { createRunner } from './runner.js';
import type { LeaseGuard } from './ports.js';
import { ManualClock, MemoryLeaseStore, RecordingReporter } from './testing/index.js';
import { PERSON_CHANGED, PUBLISHER, createWorld } from './__tests__/world.js';
import { toEnvelope } from './events.js';

/*
 * The runner's lease outlives a long pass: it is renewed as the pass goes, and a pass that
 * has lost it stops, so two instances never deliver or process at the same time.
 */

/** A lease held for the first `passes` questions, and lost after. */
function leaseLostAfter(passes: number): LeaseGuard & { asked: number } {
  const guard = {
    asked: 0,
    stillHeld() {
      guard.asked += 1;
      return okAsync(guard.asked <= passes);
    },
  };
  return guard;
}

describe('a pass that loses the lease', () => {
  it('delivers no further batch once another instance has taken over', async () => {
    const world = createWorld();
    await world.settle();
    await world.savePeople(
      ...Array.from({ length: 250 }, (_, index) => ({ id: `p${index}`, name: `P${index}` })),
    );
    const sent = () =>
      world.network.requests.filter((request) => request.url.endsWith('/deliveries')).length;
    const before = sent();
    (await world.publisher.publisher!.deliverPending(leaseLostAfter(1)))._unsafeUnwrap();
    expect(sent() - before).toBe(1);
  });

  it('processes no further event once another instance has taken over', async () => {
    const world = createWorld();
    await world.settle();
    const subscriber = world.subscriber.subscriber!;
    const [local] = world.subscriberStore.subscriptions.values();
    const events = [1, 2, 3].map((position) =>
      toEnvelope({
        id: crypto.randomUUID(),
        source: PUBLISHER,
        type: PERSON_CHANGED,
        subject: `p${position}`,
        subjectVersion: 1,
        time: new Date('2026-12-08T10:00:00.000Z'),
        position,
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        data: { id: `p${position}`, name: 'P' },
      }),
    );
    await subscriber.receive(PUBLISHER, { subscription: local!.id, events });
    (await subscriber.processPending(leaseLostAfter(1)))._unsafeUnwrap();
    expect(world.copy.byId.size).toBe(1);
  });

  it('stops taking the initial copy, without counting it as a failure', async () => {
    const world = createWorld();
    await world.savePeople(
      ...Array.from({ length: 250 }, (_, index) => ({ id: `p${index}`, name: `P${index}` })),
    );
    // Held to store the subscription and to read the first page; lost before the second.
    (await world.subscriber.subscriber!.ensureSubscribed(leaseLostAfter(2)))._unsafeUnwrap();
    expect(world.copy.byId.size).toBe(100);
    expect(world.subscriber.subscriber!.subscribingStates().get(PUBLISHER)).toMatchObject({
      kind: 'pending',
      attempts: 0,
    });
    expect(world.subscriberReporter.reported).toEqual([]);
  });
});

describe('the runner', () => {
  it('renews the lease during a long pass, so nobody else takes it', async () => {
    const clock = new ManualClock();
    const leases = new MemoryLeaseStore();
    let heldAtTheEnd: boolean | undefined;
    const runner = createRunner({
      role: 'publisher',
      leases,
      clock,
      reporter: new RecordingReporter(),
      leaseMs: 30_000,
      steps: [
        (lease) => {
          // A pass of two minutes, asking between batches.
          let chain = lease.stillHeld();
          for (let batch = 0; batch < 12; batch++)
            chain = chain.andThen(() => {
              clock.advance(10_000);
              return lease.stillHeld();
            });
          return chain.map((held) => {
            heldAtTheEnd = held;
          });
        },
      ],
    });
    expect((await runner.tick())._unsafeUnwrap()).toBe(true);
    expect(heldAtTheEnd).toBe(true);
    // Another instance could not have taken it at any moment of the pass.
    const now = clock.now();
    expect(
      (
        await leases.acquire(
          'event-exchange-publisher',
          'other',
          new Date(now.getTime() + 30_000),
          now,
        )
      )._unsafeUnwrap(),
    ).toBe(false);
  });

  it('tells a pass that it lost the lease when another instance took it', async () => {
    const clock = new ManualClock();
    const leases = new MemoryLeaseStore();
    let heldAfterTakeover: boolean | undefined;
    const runner = createRunner({
      role: 'subscriber',
      leases,
      clock,
      reporter: new RecordingReporter(),
      leaseMs: 30_000,
      steps: [
        (lease) => {
          // The pass hangs past its lease, and another instance takes it.
          clock.advance(31_000);
          const now = clock.now();
          return leases
            .acquire('event-exchange-subscriber', 'other', new Date(now.getTime() + 30_000), now)
            .andThen(() => lease.stillHeld())
            .map((held) => {
              heldAfterTakeover = held;
            });
        },
      ],
    });
    await runner.tick();
    expect(heldAfterTakeover).toBe(false);
  });
});
