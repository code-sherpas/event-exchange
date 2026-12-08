import { Result, ResultAsync, errAsync, okAsync } from 'neverthrow';
import type {
  Clock,
  CredentialFailure,
  CredentialProvider,
  StoreFailure,
} from '@code-sherpas/event-exchange';
import { cachedDiscovery } from './discovery.js';
import { decrypt, encrypt, parseKey, type InvalidKey } from './encryption.js';
import { auth0Profile, type TokenProfile } from './profiles.js';

/** Where the token is shared by every instance and deploy of the application. */
export interface AccessTokenCache {
  read(
    audience: string,
  ): ResultAsync<
    { readonly ciphertext: string; readonly expiresAt: Date } | undefined,
    StoreFailure
  >;
  write(
    audience: string,
    token: { readonly ciphertext: string; readonly expiresAt: Date },
  ): ResultAsync<void, StoreFailure>;
  delete(audience: string): ResultAsync<void, StoreFailure>;
}

export interface ClientCredentialsConfig {
  /** The authorization server, such as `https://code-sherpas.eu.auth0.com/`. */
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The API identifier — the audience — of each application this one calls. */
  readonly audiences: Readonly<Record<string, string>>;
  readonly cache: AccessTokenCache;
  /** 32 bytes in base64, from the application's environment. */
  readonly encryptionKey: string;
  readonly profile?: TokenProfile;
  readonly clock?: Clock;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** A token this close to expiring is renewed rather than used. */
  readonly renewBeforeMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RENEW_BEFORE_MS = 5 * 60 * 1000;

type FreshToken = { readonly accessToken: string; readonly expiresAt: Date };

/** The token endpoint answers JSON; anything else, such as a proxy's error page, reads as empty. */
const parseBody = (text: string): Record<string, unknown> =>
  Result.fromThrowable(
    (): unknown => JSON.parse(text),
    () => undefined,
  )()
    .map((body) =>
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {},
    )
    .unwrapOr({});

/**
 * The credential this application presents to another: an access token obtained with
 * OAuth 2.0 client credentials, kept encrypted in the application's database and asked
 * for again only when it expires.
 */
export function createClientCredentialsProvider(
  config: ClientCredentialsConfig,
): Result<CredentialProvider, InvalidKey> {
  return parseKey(config.encryptionKey).map((key) => buildProvider(config, key));
}

function buildProvider(config: ClientCredentialsConfig, key: Buffer): CredentialProvider {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const renewBeforeMs = config.renewBeforeMs ?? DEFAULT_RENEW_BEFORE_MS;
  const profile = config.profile ?? auth0Profile;
  const now = () => (config.clock ?? { now: () => new Date() }).now();
  const metadata = cachedDiscovery(config.issuer, doFetch, timeoutMs);
  /** One request at a time per audience within this process. */
  const inFlight = new Map<string, Promise<Result<string, CredentialFailure>>>();

  const unavailable = (message: string): CredentialFailure => ({
    kind: 'provider-unavailable',
    message,
  });

  function requestToken(audience: string): ResultAsync<FreshToken, CredentialFailure> {
    return metadata()
      .mapErr((failure) => unavailable(failure.message))
      .andThen(({ tokenEndpoint }) =>
        ResultAsync.fromPromise(
          (async () => {
            const response = await doFetch(tokenEndpoint, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
              },
              body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: config.clientId,
                client_secret: config.clientSecret,
                ...profile.tokenRequestParameters(audience),
              }),
              signal: AbortSignal.timeout(timeoutMs),
            });
            return { status: response.status, body: parseBody(await response.text()) };
          })(),
          (error) =>
            unavailable(
              `the token endpoint did not answer: ${error instanceof Error ? error.message : String(error)}`,
            ),
        ),
      )
      .andThen(({ status, body }): ResultAsync<FreshToken, CredentialFailure> => {
        const description = `${String(body['error'] ?? status)}: ${String(body['error_description'] ?? '')}`;
        if (status >= 500 || status === 429)
          return errAsync(unavailable(`the token endpoint answered ${description}`));
        if (status !== 200)
          return errAsync({
            kind: 'credentials-rejected',
            message: `the token endpoint refused the credentials: ${description}`,
          });
        const { access_token, expires_in } = body;
        if (typeof access_token !== 'string' || typeof expires_in !== 'number')
          return errAsync(unavailable('the token endpoint answered without a token'));
        return okAsync({
          accessToken: access_token,
          expiresAt: new Date(now().getTime() + expires_in * 1000),
        });
      });
  }

  function storedToken(audience: string): ResultAsync<string | undefined, CredentialFailure> {
    return config.cache
      .read(audience)
      .mapErr((failure) => unavailable(`the token cache could not be read: ${failure.operation}`))
      .andThen((stored) => {
        if (stored === undefined) return okAsync(undefined);
        if (stored.expiresAt.getTime() - renewBeforeMs <= now().getTime())
          return okAsync(undefined);
        const decrypted = decrypt(key, stored.ciphertext);
        if (decrypted.isOk()) return okAsync(decrypted.value);
        // Encrypted under another key, or damaged: discard it and ask for another.
        return config.cache
          .delete(audience)
          .mapErr((failure) =>
            unavailable(`the token cache could not be cleaned: ${failure.operation}`),
          )
          .map(() => undefined);
      });
  }

  function obtain(audience: string): ResultAsync<string, CredentialFailure> {
    return storedToken(audience).andThen((stored) => {
      if (stored !== undefined) return okAsync(stored);
      return requestToken(audience).andThen((fresh) =>
        config.cache
          .write(audience, {
            ciphertext: encrypt(key, fresh.accessToken),
            expiresAt: fresh.expiresAt,
          })
          // The token is good even if it could not be shared: use it.
          .orElse(() => okAsync(undefined))
          .map(() => fresh.accessToken),
      );
    });
  }

  return {
    authorizationFor(application) {
      const audience = config.audiences[application];
      if (audience === undefined)
        return errAsync({
          kind: 'credentials-rejected',
          message: `no audience is configured for ${application}`,
        });
      const pending =
        inFlight.get(audience) ??
        Promise.resolve(obtain(audience)).finally(() => {
          inFlight.delete(audience);
        });
      inFlight.set(audience, pending);
      return new ResultAsync(pending).map((token) => `Bearer ${token}`);
    },
    forget(application) {
      const audience = config.audiences[application];
      if (audience === undefined) return okAsync(undefined);
      // If the token cannot be deleted, it is still asked for again once it expires.
      return config.cache.delete(audience).orElse(() => okAsync(undefined));
    },
  };
}
