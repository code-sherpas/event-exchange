import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Result, err, ok } from 'neverthrow';

/*
 * The access token is stored encrypted, with AES-256-GCM, under a key only the
 * application's environment has, so reading its database does not hand anyone a token.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type InvalidKey = { readonly kind: 'invalid-encryption-key'; readonly message: string };
export type Undecryptable = { readonly kind: 'undecryptable' };

/** The key is 32 random bytes in base64: `openssl rand -base64 32`. */
export function parseKey(base64: string): Result<Buffer, InvalidKey> {
  const key = Buffer.from(base64, 'base64');
  return key.length === 32
    ? ok(key)
    : err({
        kind: 'invalid-encryption-key',
        message: 'the encryption key must be 32 bytes in base64',
      });
}

export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

export const decrypt = (key: Buffer, stored: string): Result<string, Undecryptable> =>
  Result.fromThrowable(
    () => {
      const bytes = Buffer.from(stored, 'base64');
      const decipher = createDecipheriv(ALGORITHM, key, bytes.subarray(0, IV_BYTES));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([
        decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
    },
    (): Undecryptable => ({ kind: 'undecryptable' }),
  )();
