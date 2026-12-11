import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { errAsync, ResultAsync } from 'neverthrow';
import type pg from 'pg';
import { z } from 'zod';
import {
  createEventExchange,
  handle,
  type AvailabilitySignal,
  type EventExchange,
  type EventToRecord,
} from '@code-sherpas/event-exchange';
import { ManualClock, RecordingReporter } from '@code-sherpas/event-exchange/testing';
import {
  createPostgresAccessTokenCache,
  createPostgresLeaseStore,
  createPostgresPublisherStore,
  createPostgresSubscriberStore,
} from '@code-sherpas/event-exchange-postgres';
import {
  createClientCredentialsProvider,
  createJwtCallerIdentifier,
} from '@code-sherpas/event-exchange-oauth2';
import { createTestDatabase, type TestDatabase } from '../support/postgres.js';
import type { TestIssuer } from '../support/oauth-issuer.js';

/*
 * Test applications, each with its own Postgres database, its own HTTP server and its
 * own credentials from the test issuer: a publisher of people and subscribers that keep a
 * copy. Only the clock is shared and moved by hand, so retries can be driven.
 */

export const PEOPLE = 'people-web-service';
export const SCHOOL = 'school-web-application';
export const LIBRARY = 'library-worker';

export const personChangedV1 = z.object({ id: z.string(), name: z.string() });
export const personChangedV2 = z.object({
  id: z.string(),
  givenName: z.string(),
  familyName: z.string(),
});
export const personDeletedV1 = z.object({ id: z.string(), version: z.number() });

const ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');
const KEY = (name: string) => `${name}-client`;
export const clientOf = (name: string) => ({ clientId: KEY(name), clientSecret: `${name}-secret` });

async function startHttp(): Promise<{
  baseUrl: string;
  server: Server;
  setListener: (listener: EventExchange<unknown>['nodeListener']) => void;
  state: { up: boolean };
}> {
  let listener: EventExchange<unknown>['nodeListener'] | undefined;
  const state = { up: true };
  const server = createServer((request, response) => {
    if (!state.up || listener === undefined) {
      request.socket.destroy();
      return;
    }
    listener(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/event-exchange`;
  return { baseUrl, server, setListener: (next) => (listener = next), state };
}

export interface Application {
  readonly name: string;
  readonly baseUrl: string;
  readonly db: TestDatabase;
  readonly exchange: EventExchange<pg.PoolClient>;
  readonly reporter: RecordingReporter;
  tick(): Promise<void>;
  takeDown(): void;
  bringUp(): void;
  stop(): Promise<void>;
}

async function prepareTables(db: TestDatabase): Promise<void> {
  await db.pool.query(`
    create table person (id text primary key, name text not null, version integer not null);
    create table person_copy (id text primary key, name text not null, version integer not null);
    create table applied (id serial primary key, type text not null, subject text not null, version integer not null);`);
}

interface Common {
  readonly name: string;
  readonly issuer: TestIssuer;
  readonly clock: ManualClock;
  /** Audiences are the applications' base URLs. */
  readonly audiences: Record<string, string>;
}

function authentication(common: Common, baseUrl: string, db: TestDatabase) {
  return {
    callerIdentifier: createJwtCallerIdentifier({
      issuer: common.issuer.issuer,
      audience: baseUrl,
      applications: Object.fromEntries([PEOPLE, SCHOOL, LIBRARY].map((name) => [KEY(name), name])),
    }),
    credentials: createClientCredentialsProvider({
      issuer: common.issuer.issuer,
      ...clientOf(common.name),
      audiences: common.audiences,
      cache: createPostgresAccessTokenCache(db.database.pool),
      encryptionKey: ENCRYPTION_KEY,
    })._unsafeUnwrap(),
  };
}

export interface PeopleApplication extends Application {
  /** The audience to ask a token for when delivering to `name`: its base URL. */
  readonly audiences: Record<string, string>;
  /** Its HTTP server, kept across a redeploy so its address does not change. */
  readonly http: Awaited<ReturnType<typeof startHttp>>;
  /** Saves people in one operation: the change and its events, in one transaction. */
  savePeople(
    people: ReadonlyArray<{ id: string; name: string }>,
    options?: { failAfterRecording?: boolean; withV2?: boolean },
  ): Promise<void>;
  deletePerson(id: string): Promise<void>;
}

export async function startPeople(
  common: Omit<Common, 'name' | 'audiences'>,
  options: {
    readonly allowList: Readonly<Record<string, readonly string[]>>;
    /** The publisher's retention: the library's default when left out. */
    readonly retentionMs?: number;
    readonly db?: TestDatabase;
    readonly http?: Awaited<ReturnType<typeof startHttp>>;
  },
): Promise<PeopleApplication> {
  const db = options.db ?? (await createTestDatabase());
  if (options.db === undefined) await prepareTables(db);
  const http = options.http ?? (await startHttp());
  const reporter = new RecordingReporter();
  const audiences: Record<string, string> = {};
  const full: Common = { ...common, name: PEOPLE, audiences };

  const dump = (cursor: string | null, limit: number) =>
    ResultAsync.fromPromise(
      db.pool.query('select id, name, version from person where id > $1 order by id limit $2', [
        cursor ?? '',
        limit + 1,
      ]),
      (cause) => ({ kind: 'dump-read-failure' as const, cause }),
    ).map(({ rows }) => ({
      items: rows.slice(0, limit).map((row: { id: string; name: string; version: number }) => ({
        subject: row.id,
        subjectVersion: row.version,
        data: { id: row.id, name: row.name },
      })),
      nextCursor: rows.length > limit ? (rows[limit - 1] as { id: string }).id : null,
    }));

  const exchange = createEventExchange<pg.PoolClient>({
    application: PEOPLE,
    basePath: '/event-exchange',
    ...authentication(full, http.baseUrl, db),
    reporter,
    leases: createPostgresLeaseStore(db.database.pool),
    clock: common.clock,
    httpTimeoutMs: 2000,
    publisher: {
      eventTypes: [
        {
          type: 'person.changed.v1',
          schema: personChangedV1,
          dump: ({ cursor, limit }) => dump(cursor, limit),
        },
        { type: 'person.changed.v2', schema: personChangedV2 },
        { type: 'person.deleted.v1', schema: personDeletedV1 },
      ],
      allowList: options.allowList,
      // The test applications listen on 127.0.0.1 over plain HTTP.
      allowHttpDeliveryUrls: true,
      store: createPostgresPublisherStore(db.database, { application: PEOPLE }),
      ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    },
  })._unsafeUnwrap();
  http.setListener(exchange.nodeListener as EventExchange<unknown>['nodeListener']);
  const publisher = exchange.publisher!;

  async function operation(
    work: (client: pg.PoolClient) => Promise<EventToRecord[]>,
    failAfterRecording = false,
  ) {
    await db.database.transaction(async (client) => {
      const events = await work(client);
      const recorded = await publisher.record(client, events);
      if (recorded.isErr()) throw new Error(JSON.stringify(recorded.error));
      if (failAfterRecording) throw new Error('the operation failed after recording');
    });
  }

  const ownsDatabase = options.db === undefined;
  const ownsHttp = options.http === undefined;
  return {
    name: PEOPLE,
    audiences,
    http,
    baseUrl: http.baseUrl,
    db,
    exchange,
    reporter,
    async tick() {
      await exchange.runners.publisher?.tick();
    },
    takeDown: () => (http.state.up = false),
    bringUp: () => (http.state.up = true),
    async stop() {
      await exchange.stop();
      if (ownsHttp) {
        http.server.closeAllConnections();
        await new Promise((resolve) => http.server.close(resolve));
      }
      if (ownsDatabase) await db.drop();
    },
    savePeople: (people, saveOptions = {}) =>
      operation(async (client) => {
        const events: EventToRecord[] = [];
        for (const person of people) {
          const { rows } = await client.query(
            `insert into person (id, name, version) values ($1, $2, 1)
             on conflict (id) do update set name = excluded.name, version = person.version + 1 returning version`,
            [person.id, person.name],
          );
          const version = (rows[0] as { version: number }).version;
          events.push({
            type: 'person.changed.v1',
            subject: person.id,
            subjectVersion: version,
            data: person,
          });
          if (saveOptions.withV2 === true) {
            const [givenName = '', familyName = ''] = person.name.split(' ');
            events.push({
              type: 'person.changed.v2',
              subject: person.id,
              subjectVersion: version,
              data: { id: person.id, givenName, familyName },
            });
          }
        }
        return events;
      }, saveOptions.failAfterRecording),
    deletePerson: (id) =>
      operation(async (client) => {
        const { rows } = await client.query('delete from person where id = $1 returning version', [
          id,
        ]);
        const version = (rows[0] as { version: number }).version + 1;
        return [
          {
            type: 'person.deleted.v1',
            subject: id,
            subjectVersion: version,
            data: { id, version },
          },
        ];
      }),
  };
}

export interface CopyApplication extends Application {
  copy(): Promise<Array<{ id: string; name: string; version: number }>>;
  applied(): Promise<number>;
  failHandlerWith: 'transient' | 'permanent' | undefined;
}

export async function startCopy(
  common: Omit<Common, 'audiences'> & { readonly publisherUrl: string },
  options: {
    readonly types?: readonly ('person.changed.v1' | 'person.changed.v2' | 'person.deleted.v1')[];
    /** Left out, the subscription takes the initial copy. */
    readonly initialCopy?: boolean;
    /** The largest body its routes read; the library's default when left out. */
    readonly maxRequestBodyBytes?: number;
    /**
     * How its handlers treat a write that fails: `declared`, the default, returns it as a
     * transient failure; `not-expected` assumes the write cannot fail, so what the database
     * throws escapes the handler, as in an application with that bug.
     */
    readonly failedWrites?: 'declared' | 'not-expected';
    /** Where it signals its availability: nowhere when left out. */
    readonly availability?: AvailabilitySignal;
  } = {},
): Promise<CopyApplication> {
  const db = await createTestDatabase();
  await prepareTables(db);
  const http = await startHttp();
  const reporter = new RecordingReporter();
  const state: { failHandlerWith: 'transient' | 'permanent' | undefined } = {
    failHandlerWith: undefined,
  };

  function apply(
    type: string,
    subject: string,
    version: number,
    client: pg.PoolClient,
    write: () => Promise<unknown>,
  ) {
    if (state.failHandlerWith !== undefined)
      return errAsync({ kind: state.failHandlerWith, reason: 'told to fail' } as const);
    async function writeAndMarkApplied(): Promise<void> {
      await write();
      await client.query('insert into applied (type, subject, version) values ($1, $2, $3)', [
        type,
        subject,
        version,
      ]);
    }
    switch (options.failedWrites ?? 'declared') {
      case 'declared':
        return ResultAsync.fromPromise(writeAndMarkApplied(), () => ({
          kind: 'transient' as const,
          reason: 'the copy could not be written',
        }));
      case 'not-expected':
        return ResultAsync.fromSafePromise(writeAndMarkApplied());
    }
  }

  const handlers = {
    'person.changed.v1': handle<pg.PoolClient, typeof personChangedV1>(
      'person.changed.v1',
      personChangedV1,
      (s, client) =>
        apply(s.type, s.subject, s.subjectVersion, client, () =>
          client.query(
            `insert into person_copy (id, name, version) values ($1, $2, $3)
           on conflict (id) do update set name = excluded.name, version = excluded.version
           where person_copy.version < excluded.version`,
            [s.subject, s.data.name, s.subjectVersion],
          ),
        ),
    ),
    'person.changed.v2': handle<pg.PoolClient, typeof personChangedV2>(
      'person.changed.v2',
      personChangedV2,
      (s, client) =>
        apply(s.type, s.subject, s.subjectVersion, client, () =>
          client.query(
            `insert into person_copy (id, name, version) values ($1, $2, $3)
           on conflict (id) do update set name = excluded.name, version = excluded.version
           where person_copy.version < excluded.version`,
            [s.subject, `${s.data.givenName} ${s.data.familyName}`, s.subjectVersion],
          ),
        ),
    ),
    'person.deleted.v1': handle<pg.PoolClient, typeof personDeletedV1>(
      'person.deleted.v1',
      personDeletedV1,
      (s, client) =>
        apply(s.type, s.subject, s.subjectVersion, client, () =>
          client.query('delete from person_copy where id = $1 and version < $2', [
            s.subject,
            s.subjectVersion,
          ]),
        ),
    ),
  };
  const types = options.types ?? ['person.changed.v1', 'person.deleted.v1'];

  const exchange = createEventExchange<pg.PoolClient>({
    application: common.name,
    basePath: '/event-exchange',
    ...authentication(
      { ...common, audiences: { [PEOPLE]: common.publisherUrl } },
      http.baseUrl,
      db,
    ),
    reporter,
    leases: createPostgresLeaseStore(db.database.pool),
    ...(options.availability === undefined ? {} : { availability: options.availability }),
    clock: common.clock,
    httpTimeoutMs: 2000,
    ...(options.maxRequestBodyBytes === undefined
      ? {}
      : { maxRequestBodyBytes: options.maxRequestBodyBytes }),
    subscriber: {
      baseUrl: http.baseUrl,
      publishers: { [PEOPLE]: common.publisherUrl },
      subscriptions: [
        {
          publisher: PEOPLE,
          eventTypes: types.map((type) => handlers[type]),
          ...(options.initialCopy === undefined ? {} : { initialCopy: options.initialCopy }),
        },
      ],
      store: createPostgresSubscriberStore(db.database),
    },
  })._unsafeUnwrap();
  http.setListener(exchange.nodeListener as EventExchange<unknown>['nodeListener']);

  return {
    name: common.name,
    baseUrl: http.baseUrl,
    db,
    exchange,
    reporter,
    get failHandlerWith() {
      return state.failHandlerWith;
    },
    set failHandlerWith(value) {
      state.failHandlerWith = value;
    },
    async tick() {
      await exchange.runners.subscriber?.tick();
    },
    takeDown: () => (http.state.up = false),
    bringUp: () => (http.state.up = true),
    async stop() {
      await exchange.stop();
      http.server.closeAllConnections();
      await new Promise((resolve) => http.server.close(resolve));
      await db.drop();
    },
    async copy() {
      const { rows } = await db.pool.query('select id, name, version from person_copy order by id');
      return rows as Array<{ id: string; name: string; version: number }>;
    },
    async applied() {
      const { rows } = await db.pool.query('select count(*)::int as count from applied');
      return (rows[0] as { count: number }).count;
    },
  };
}

export { startHttp };
