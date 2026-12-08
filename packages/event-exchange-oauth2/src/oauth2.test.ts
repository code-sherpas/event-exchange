import { afterEach, describe, expect, it } from 'vitest';
import { okAsync } from 'neverthrow';
import { createRequestHandler } from '@code-sherpas/event-exchange';
import { ManualClock } from '@code-sherpas/event-exchange/testing';
import { startTestIssuer, type TestIssuer } from '../../../tests/support/oauth-issuer.js';
import { createClientCredentialsProvider, type AccessTokenCache } from './client-credentials.js';
import { createJwtCallerIdentifier } from './verifier.js';
import { rfc9068Profile } from './profiles.js';

/* Against an authorization server of its own, over real HTTP. */

const PEOPLE_AUDIENCE = 'https://people.test/event-exchange';
const SCHOOL = { clientId: 'school-client', clientSecret: 'school-secret' };
const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');

let issuer: TestIssuer;

afterEach(async () => {
  await issuer.close();
});

class MemoryTokenCache implements AccessTokenCache {
  readonly tokens = new Map<string, { ciphertext: string; expiresAt: Date }>();
  read(audience: string) {
    return okAsync(this.tokens.get(audience));
  }
  write(audience: string, token: { ciphertext: string; expiresAt: Date }) {
    this.tokens.set(audience, token);
    return okAsync(undefined);
  }
  delete(audience: string) {
    this.tokens.delete(audience);
    return okAsync(undefined);
  }
}

function identifier(profile?: typeof rfc9068Profile) {
  return createJwtCallerIdentifier({
    issuer: issuer.issuer,
    audience: PEOPLE_AUDIENCE,
    applications: { [SCHOOL.clientId]: 'school-web-application' },
    ...(profile === undefined ? {} : { profile }),
  });
}

function provider(
  cache: AccessTokenCache,
  overrides: { clientSecret?: string; encryptionKey?: string; clock?: ManualClock } = {},
) {
  return createClientCredentialsProvider({
    issuer: issuer.issuer,
    clientId: SCHOOL.clientId,
    clientSecret: overrides.clientSecret ?? SCHOOL.clientSecret,
    audiences: { 'people-web-service': PEOPLE_AUDIENCE },
    cache,
    encryptionKey: overrides.encryptionKey ?? KEY,
    ...(overrides.clock === undefined ? {} : { clock: overrides.clock }),
  })._unsafeUnwrap();
}

describe('identifying the caller, with the Auth0 profile', () => {
  it('names the application whose client credentials token it is', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const token = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: issuer.applicationClaims(SCHOOL.clientId),
    });
    expect((await identifier().identify(`Bearer ${token}`))._unsafeUnwrap()).toBe(
      'school-web-application',
    );
  });

  it.each([
    ['no header', async () => undefined, 'missing-credentials'],
    ['a header that is not a bearer token', async () => 'Basic c2Nob29s', 'malformed-token'],
    ['a bearer that is not a JWT', async () => 'Bearer not-a-jwt', 'malformed-token'],
    [
      'an expired token',
      async () =>
        `Bearer ${await issuer.mint({ audience: PEOPLE_AUDIENCE, payload: issuer.applicationClaims(SCHOOL.clientId), expiresInSeconds: -60 })}`,
      'expired-token',
    ],
    [
      'a token for another audience',
      async () =>
        `Bearer ${await issuer.mint({ audience: 'https://other.test', payload: issuer.applicationClaims(SCHOOL.clientId) })}`,
      'wrong-audience',
    ],
    [
      'a token signed with another key',
      async () =>
        `Bearer ${await issuer.mint({ audience: PEOPLE_AUDIENCE, payload: issuer.applicationClaims(SCHOOL.clientId), signWith: 'stranger-key' })}`,
      'invalid-token',
    ],
    [
      'a token from another issuer',
      async () =>
        `Bearer ${await issuer.mint({ audience: PEOPLE_AUDIENCE, payload: issuer.applicationClaims(SCHOOL.clientId), issuer: 'https://stranger.test/' })}`,
      'invalid-token',
    ],
    [
      "a person's token",
      async () =>
        `Bearer ${await issuer.mint({ audience: PEOPLE_AUDIENCE, payload: { sub: 'google-oauth2|1234', azp: SCHOOL.clientId } })}`,
      'person-token',
    ],
    [
      'a token of an application it does not know',
      async () =>
        `Bearer ${await issuer.mint({ audience: PEOPLE_AUDIENCE, payload: issuer.applicationClaims('stranger-client') })}`,
      'unknown-application',
    ],
  ])('refuses %s', async (_, header, reason) => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    expect((await identifier().identify(await header()))._unsafeUnwrapErr()).toMatchObject({
      kind: 'rejected',
      reason,
    });
  });

  it('cannot tell, and says so, when the issuer does not answer', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const token = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: issuer.applicationClaims(SCHOOL.clientId),
    });
    issuer.up = false;
    expect((await identifier().identify(`Bearer ${token}`))._unsafeUnwrapErr()).toMatchObject({
      kind: 'verifier-unavailable',
    });
  });

  it('refuses every route of the library, with the reason, before doing anything', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const handler = createRequestHandler({
      basePath: '/event-exchange',
      callerIdentifier: identifier(),
    });
    const person = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: { sub: 'auth0|someone' },
    });
    for (const [path, method] of [
      ['/v1/subscriptions', 'POST'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000', 'DELETE'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000/dump', 'GET'],
      ['/v1/subscriptions/6f1c2b9a-8e4d-4f30-92ab-45cd00000000/activate', 'POST'],
      ['/v1/deliveries', 'POST'],
    ] as const) {
      const response = await handler(
        new Request(`https://people.test/event-exchange${path}`, {
          method,
          headers: { authorization: `Bearer ${person}` },
        }),
      );
      expect(response.status).toBe(401);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'person-token',
      );
    }
  });
});

describe('identifying the caller, with the RFC 9068 profile', () => {
  it('accepts an at+jwt whose subject is the client, discovered at the RFC 8414 path', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'rfc9068' });
    const token = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: issuer.applicationClaims(SCHOOL.clientId),
    });
    expect((await identifier(rfc9068Profile).identify(`Bearer ${token}`))._unsafeUnwrap()).toBe(
      'school-web-application',
    );
  });

  it("refuses a person's token, whose subject is not the client", async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'rfc9068' });
    const token = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: { sub: 'person-42', client_id: SCHOOL.clientId },
    });
    expect(
      (await identifier(rfc9068Profile).identify(`Bearer ${token}`))._unsafeUnwrapErr(),
    ).toMatchObject({ reason: 'person-token' });
  });

  it('refuses a token that is not typed as an access token', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'rfc9068' });
    const token = await issuer.mint({
      audience: PEOPLE_AUDIENCE,
      payload: issuer.applicationClaims(SCHOOL.clientId),
      typ: 'JWT',
    });
    expect(
      (await identifier(rfc9068Profile).identify(`Bearer ${token}`))._unsafeUnwrapErr(),
    ).toMatchObject({ reason: 'person-token' });
  });
});

describe('obtaining a credential', () => {
  it('asks for a token once and keeps it, encrypted, for every instance', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const cache = new MemoryTokenCache();
    const first = (await provider(cache).authorizationFor('people-web-service'))._unsafeUnwrap();
    // Another instance, or the next deploy, with the same database.
    const second = (await provider(cache).authorizationFor('people-web-service'))._unsafeUnwrap();
    expect(second).toBe(first);
    expect(issuer.tokenRequests).toHaveLength(1);
    expect(issuer.tokenRequests[0]).toMatchObject({
      grant_type: 'client_credentials',
      audience: PEOPLE_AUDIENCE,
    });
    const stored = cache.tokens.get(PEOPLE_AUDIENCE);
    expect(stored?.ciphertext).not.toContain(first.replace('Bearer ', '').slice(0, 20));
    // And the token it obtained is one the publisher accepts.
    expect((await identifier().identify(first))._unsafeUnwrap()).toBe('school-web-application');
  });

  it('asks once when many calls need the token at the same time', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const credentials = provider(new MemoryTokenCache());
    await Promise.all(
      Array.from({ length: 5 }, () => credentials.authorizationFor('people-web-service')),
    );
    expect(issuer.tokenRequests).toHaveLength(1);
  });

  it('asks for a new token when the stored one is about to expire', async () => {
    issuer = await startTestIssuer({
      clients: [SCHOOL],
      profile: 'auth0',
      tokenLifetimeSeconds: 3600,
    });
    const clock = new ManualClock(new Date());
    const cache = new MemoryTokenCache();
    await provider(cache, { clock }).authorizationFor('people-web-service');
    clock.advance(56 * 60 * 1000);
    await provider(cache, { clock }).authorizationFor('people-web-service');
    expect(issuer.tokenRequests).toHaveLength(2);
  });

  it('discards a stored token it cannot decrypt and asks for another', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const cache = new MemoryTokenCache();
    await provider(cache, { encryptionKey: OTHER_KEY }).authorizationFor('people-web-service');
    const obtained = await provider(cache).authorizationFor('people-web-service');
    expect(obtained.isOk()).toBe(true);
    expect(issuer.tokenRequests).toHaveLength(2);
  });

  it('fails with credentials rejected when the provider refuses them', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const outcome = await provider(new MemoryTokenCache(), {
      clientSecret: 'wrong',
    }).authorizationFor('people-web-service');
    expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: 'credentials-rejected' });
  });

  it('fails as unavailable, which is retried, when the provider does not answer', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    issuer.up = false;
    const outcome = await provider(new MemoryTokenCache()).authorizationFor('people-web-service');
    expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: 'provider-unavailable' });
  });

  it('refuses to call an application it has no audience for', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const outcome = await provider(new MemoryTokenCache()).authorizationFor('stranger-worker');
    expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: 'credentials-rejected' });
    expect(issuer.tokenRequests).toEqual([]);
  });

  it('refuses an encryption key that is not 32 bytes', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const created = createClientCredentialsProvider({
      issuer: issuer.issuer,
      clientId: SCHOOL.clientId,
      clientSecret: SCHOOL.clientSecret,
      audiences: {},
      cache: new MemoryTokenCache(),
      encryptionKey: 'c2hvcnQ=',
    });
    expect(created._unsafeUnwrapErr().kind).toBe('invalid-encryption-key');
  });
});

describe('forgetting a refused credential', () => {
  it('deletes the stored token, so the next call asks for a new one', async () => {
    issuer = await startTestIssuer({ clients: [SCHOOL], profile: 'auth0' });
    const cache = new MemoryTokenCache();
    const credentials = provider(cache);
    await credentials.authorizationFor('people-web-service');
    (await credentials.forget('people-web-service'))._unsafeUnwrap();
    expect(cache.tokens.size).toBe(0);
    await credentials.authorizationFor('people-web-service');
    expect(issuer.tokenRequests).toHaveLength(2);
  });
});
