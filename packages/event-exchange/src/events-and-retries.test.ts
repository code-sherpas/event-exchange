import { describe, expect, it } from 'vitest';
import { parseEnvelope, toEnvelope, type LoggedEvent } from './events.js';
import {
  PERMANENT_WAITS_MS,
  TRANSIENT_MAX_WAIT_MS,
  afterFailure,
  type QueueHealth,
} from './subscriptions.js';

const event: LoggedEvent = {
  id: '6f1c2b9a-8e4d-4f30-92ab-45cd00000001',
  source: 'people-web-service',
  type: 'person.changed.v1',
  subject: 'ana',
  subjectVersion: 3,
  time: new Date('2026-12-08T10:00:00.123Z'),
  position: 42,
  traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
  data: { id: 'ana', name: 'Ana' },
};

describe('the envelope', () => {
  it('crosses as CloudEvents 1.0 JSON and comes back as it left', () => {
    const crossed = JSON.parse(JSON.stringify(toEnvelope(event)));
    expect(crossed).toEqual({
      specversion: '1.0',
      id: event.id,
      source: 'people-web-service',
      type: 'person.changed.v1',
      subject: 'ana',
      time: '2026-12-08T10:00:00.123Z',
      datacontenttype: 'application/json',
      data: { id: 'ana', name: 'Ana' },
      position: 42,
      subjectversion: 3,
      traceparent: event.traceparent,
    });
    expect(parseEnvelope(crossed)._unsafeUnwrap()).toEqual(event);
  });

  it.each([
    ['a version other than 1.0', { specversion: '0.3' }],
    ['an id that is not a UUIDv4', { id: '42' }],
    ['a source that is not an application name', { source: 'People' }],
    ['a type without its major version', { type: 'person.changed' }],
    ['an empty subject', { subject: '' }],
    ['a time without milliseconds', { time: '2026-12-08T10:00:00Z' }],
    ['a time with an offset', { time: '2026-12-08T11:00:00.123+01:00' }],
    ['another content type', { datacontenttype: 'text/plain' }],
    ['a position that is not a positive integer', { position: 0 }],
    ['a subject version that is a string', { subjectversion: '3' }],
    [
      'a traceparent of zeros',
      { traceparent: '00-00000000000000000000000000000000-b7ad6b7169203331-01' },
    ],
  ])('refuses %s', (_, change) => {
    expect(parseEnvelope({ ...toEnvelope(event), ...change }).isErr()).toBe(true);
  });

  it('refuses an envelope without data', () => {
    const { data: _data, ...withoutData } = toEnvelope(event);
    expect(parseEnvelope(withoutData).isErr()).toBe(true);
  });
});

describe('the retry policy', () => {
  const now = new Date('2026-12-08T10:00:00.000Z');
  const healthy: QueueHealth = { kind: 'healthy' };

  function failRepeatedly(kind: 'transient' | 'permanent', times: number) {
    let health: QueueHealth = healthy;
    const waits: number[] = [];
    for (let attempt = 0; attempt < times; attempt++) {
      const next = afterFailure(health, { class: kind, message: 'no' }, now);
      if (next.kind === 'stop') return { waits, stopped: true };
      waits.push(next.health.nextAttemptAt.getTime() - now.getTime());
      health = next.health;
    }
    return { waits, stopped: false };
  }

  it('waits longer after each transient failure, up to an hour, and never stops', () => {
    const { waits, stopped } = failRepeatedly('transient', 40);
    expect(waits.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
    expect(Math.max(...waits)).toBe(TRANSIENT_MAX_WAIT_MS);
    expect(stopped).toBe(false);
  });

  it('stops at the sixth permanent failure, after five retries', () => {
    expect(failRepeatedly('permanent', 5)).toEqual({
      waits: [...PERMANENT_WAITS_MS],
      stopped: false,
    });
    expect(failRepeatedly('permanent', 6).stopped).toBe(true);
  });

  it('keeps when the failing started across kinds of failure', () => {
    const first = afterFailure(healthy, { class: 'transient', message: 'down' }, now);
    if (first.kind !== 'retry') throw new Error('expected a retry');
    const later = new Date(now.getTime() + 5000);
    const second = afterFailure(first.health, { class: 'permanent', message: 'refused' }, later);
    expect(second).toMatchObject({
      kind: 'retry',
      health: {
        failingSince: now,
        transientFailures: 1,
        permanentFailures: 1,
        lastError: 'refused',
      },
    });
  });
});
