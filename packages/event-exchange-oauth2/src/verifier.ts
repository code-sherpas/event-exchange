import { ResultAsync, errAsync, okAsync } from 'neverthrow';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { CallerIdentifier, CallerRejection, Clock } from '@code-sherpas/event-exchange';
import { cachedDiscovery } from './discovery.js';
import { auth0Profile, type TokenProfile } from './profiles.js';

export interface JwtCallerIdentifierConfig {
  /** The authorization server whose tokens are accepted. */
  readonly issuer: string;
  /** This application's API identifier: tokens issued for another audience are refused. */
  readonly audience: string;
  /** The client id of each application that may call, and its application name. */
  readonly applications: Readonly<Record<string, string>>;
  readonly profile?: TokenProfile;
  readonly clock?: Clock;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384', 'EdDSA'];

function rejected(
  reason: Extract<CallerRejection, { kind: 'rejected' }>['reason'],
  message: string,
): CallerRejection {
  return { kind: 'rejected', reason, message };
}

/** Turns what jose throws into the reason the caller is given. */
function toRejection(error: unknown): CallerRejection {
  if (error instanceof errors.JWTExpired) return rejected('expired-token', 'the token has expired');
  if (error instanceof errors.JWTClaimValidationFailed)
    return error.claim === 'aud'
      ? rejected('wrong-audience', 'the token was issued for another application')
      : rejected('invalid-token', `the token's ${error.claim} claim is not valid`);
  if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid)
    return rejected('malformed-token', 'the token is not a valid JWT');
  if (error instanceof errors.JWKSTimeout)
    return { kind: 'verifier-unavailable', message: 'the signing keys did not arrive in time' };
  if (error instanceof errors.JOSEError)
    return rejected('invalid-token', `the token is not valid: ${error.code}`);
  // Anything else is the keys not being fetched: nobody can tell whether the token is good.
  return {
    kind: 'verifier-unavailable',
    message: `the signing keys could not be fetched: ${String(error)}`,
  };
}

/**
 * Identifies the application that calls, from its OAuth 2.0 access token. It refuses a
 * missing, malformed, expired or foreign token, a person's token and an application it
 * does not know, each with its reason. It authorizes nothing: the library does that, by
 * application name.
 */
export function createJwtCallerIdentifier(config: JwtCallerIdentifierConfig): CallerIdentifier {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const profile = config.profile ?? auth0Profile;
  const metadata = cachedDiscovery(config.issuer, doFetch, timeoutMs);
  let keys: JWTVerifyGetKey | undefined;

  function signingKeys(): ResultAsync<JWTVerifyGetKey, CallerRejection> {
    if (keys !== undefined) return okAsync(keys);
    return metadata()
      .mapErr((failure): CallerRejection => ({
        kind: 'verifier-unavailable',
        message: failure.message,
      }))
      .map(({ jwksUri }) => {
        keys = createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: timeoutMs });
        return keys;
      });
  }

  return {
    identify(authorization) {
      if (authorization === undefined || authorization.trim() === '')
        return errAsync(rejected('missing-credentials', 'no Authorization header'));
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      const token = match?.[1];
      if (token === undefined)
        return errAsync(
          rejected('malformed-token', 'the Authorization header is not a bearer token'),
        );
      return signingKeys()
        .andThen((getKey) =>
          ResultAsync.fromPromise(
            jwtVerify(token, getKey, {
              issuer: config.issuer,
              audience: config.audience,
              algorithms: ALGORITHMS,
              ...(config.clock === undefined ? {} : { currentDate: config.clock.now() }),
            }),
            toRejection,
          ),
        )
        .andThen(({ payload, protectedHeader }) => {
          const clientId = profile.applicationClientId(protectedHeader, payload);
          if (clientId === undefined)
            return errAsync(
              rejected('person-token', 'the token was issued to a person, not to an application'),
            );
          const application = config.applications[clientId];
          if (application === undefined)
            return errAsync(
              rejected('unknown-application', `the client ${clientId} is not a known application`),
            );
          return okAsync(application);
        });
    },
  };
}
