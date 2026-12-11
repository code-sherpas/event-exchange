import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Availability } from '@code-sherpas/event-exchange';
import { startTestHeartbeat, type TestHeartbeat } from '../../../tests/support/heartbeat.js';
import { MAX_FAILURE_TEXT_LENGTH, createHeartbeatSignal } from './index.js';

/*
 * The heartbeat signal, against a heartbeat over real HTTP: what it sends for each
 * availability, how each answer becomes an outcome, and that its URL — a secret — is in none
 * of them.
 */

const AVAILABLE: Availability = { kind: 'available', application: 'school-web-application' };
const SINCE = new Date('2026-12-11T10:00:00.000Z');
const STOPPED: Availability = {
  kind: 'unavailable',
  application: 'school-web-application',
  situations: [
    {
      kind: 'queue-stopped',
      queue: {
        kind: 'processing',
        subscriptionId: '6f1c2b9a-8e4d-4f30-92ab-45cd00000000',
        publisher: 'people-web-service',
      },
      since: SINCE,
      lastError: 'the handler of person.changed.v1 failed unexpectedly: TypeError',
    },
    {
      kind: 'credentials-rejected',
      towards: 'people-web-service',
      since: SINCE,
      lastError: 'invalid_client',
    },
  ],
};

let heartbeat: TestHeartbeat;

beforeEach(async () => {
  heartbeat = await startTestHeartbeat();
});

afterEach(async () => {
  await heartbeat.close();
});

function signalTo(url: string) {
  return createHeartbeatSignal({ url, timeoutMs: 2000 })._unsafeUnwrap();
}

describe('signalling', () => {
  it('sends GET to the URL when nothing needs a person', async () => {
    (await signalTo(heartbeat.url).signal(AVAILABLE))._unsafeUnwrap();
    expect(heartbeat.requests).toEqual([
      { method: 'GET', path: new URL(heartbeat.url).pathname, body: '' },
    ]);
  });

  it('sends POST to /fail with every situation, in words, when something does', async () => {
    (await signalTo(heartbeat.url).signal(STOPPED))._unsafeUnwrap();
    expect(heartbeat.requests).toHaveLength(1);
    expect(heartbeat.requests[0]).toMatchObject({
      method: 'POST',
      path: `${new URL(heartbeat.url).pathname}/fail`,
    });
    expect(heartbeat.requests[0]!.body).toBe(
      [
        'school-web-application: its event exchange needs a person (2)',
        '- a queue stopped: the processing of subscription 6f1c2b9a-8e4d-4f30-92ab-45cd00000000 from people-web-service, since 2026-12-11T10:00:00.000Z; it resumes only by hand. Last error: the handler of person.changed.v1 failed unexpectedly: TypeError',
        "- this application's credentials were refused calling people-web-service, failing since 2026-12-11T10:00:00.000Z. Last error: invalid_client",
        'The detail: `event-exchange status` in the application’s shell.',
      ].join('\n'),
    );
  });

  it('opens an incident with a failure and resolves it with the next «available»', async () => {
    const signal = signalTo(heartbeat.url);
    (await signal.signal(STOPPED))._unsafeUnwrap();
    expect(heartbeat.openIncident).toBeDefined();
    (await signal.signal(AVAILABLE))._unsafeUnwrap();
    expect(heartbeat.openIncident).toBeUndefined();
    expect(heartbeat.incidentsResolved).toBe(1);
  });

  it('cuts a failure longer than a heartbeat keeps', async () => {
    const many: Availability = {
      kind: 'unavailable',
      application: 'school-web-application',
      situations: [
        STOPPED.kind === 'unavailable' ? STOPPED.situations[0] : (undefined as never),
        ...Array.from({ length: 200 }, () =>
          STOPPED.kind === 'unavailable' ? STOPPED.situations[0] : (undefined as never),
        ),
      ],
    };
    (await signalTo(heartbeat.url).signal(many))._unsafeUnwrap();
    expect(heartbeat.requests[0]!.body).toHaveLength(MAX_FAILURE_TEXT_LENGTH);
    expect(heartbeat.requests[0]!.body.endsWith('…')).toBe(true);
  });
});

describe('the outcomes, never with the URL', () => {
  it('is refused when the heartbeat does not know the URL', async () => {
    const wrong = heartbeat.url.replace('heartbeat-token', 'another-token');
    const failure = (await signalTo(wrong).signal(AVAILABLE))._unsafeUnwrapErr();
    expect(failure).toMatchObject({ kind: 'refused', status: 404 });
    expect(JSON.stringify(failure)).not.toContain('another-token');
  });

  it('is unreachable when nothing answers', async () => {
    await heartbeat.close();
    const failure = (await signalTo(heartbeat.url).signal(AVAILABLE))._unsafeUnwrapErr();
    expect(failure.kind).toBe('unreachable');
    expect(JSON.stringify(failure)).not.toContain('heartbeat-token');
    heartbeat = await startTestHeartbeat();
  });

  it('is unreachable when the heartbeat answers with a server error', async () => {
    const signal = createHeartbeatSignal({
      url: 'https://heartbeat.test/api/v1/heartbeat/secret',
      fetch: () => Promise.resolve(new Response('down', { status: 503 })),
    })._unsafeUnwrap();
    expect((await signal.signal(AVAILABLE))._unsafeUnwrapErr()).toEqual({
      kind: 'unreachable',
      message: 'the heartbeat answered 503',
    });
  });

  it('is unreachable when fetch throws, with the class of what it threw and not its words', async () => {
    const signal = createHeartbeatSignal({
      url: 'https://heartbeat.test/api/v1/heartbeat/secret',
      fetch: () =>
        Promise.reject(new TypeError('fetch failed for https://heartbeat.test/…/secret')),
    })._unsafeUnwrap();
    expect((await signal.signal(AVAILABLE))._unsafeUnwrapErr()).toEqual({
      kind: 'unreachable',
      message: 'the heartbeat did not answer: TypeError',
    });
  });
});

describe('the configuration', () => {
  it.each([
    ['not a URL', 'not a url', 'the heartbeat URL is not a URL'],
    [
      'plain HTTP to another host',
      'http://heartbeat.test/secret',
      'the heartbeat URL must be https (http only for localhost, in tests)',
    ],
  ])('refuses %s, without writing the URL', (_case, url, problem) => {
    const refused = createHeartbeatSignal({ url })._unsafeUnwrapErr();
    expect(refused).toEqual({ kind: 'invalid-configuration', problems: [problem] });
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a timeout of %s', (timeoutMs) => {
    const refused = createHeartbeatSignal({
      url: 'https://heartbeat.test/secret',
      timeoutMs,
    })._unsafeUnwrapErr();
    expect(refused.kind).toBe('invalid-configuration');
  });
});
