import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  describeSchemaViolation,
  validateAgainstSchema,
  type SchemaViolationWhere,
  type StandardSchemaV1,
} from './schema.js';
import { REFUSED_VALUE, personChangedQuotingTheValue } from './__tests__/world.js';

/*
 * Where a value fails its schema, said without what the validator said: what the library sends
 * to another application, keeps as a last error and reports. «What a validator says», in
 * docs/state-model.md.
 */

const TYPE = 'person.changed.v1';

/** A validator that throws instead of answering, with the value in what it throws. */
const throwingValidator: StandardSchemaV1 = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: function throwWithTheValue(value) {
      throw new Error(`cannot validate ${JSON.stringify(value)}`);
    },
  },
};

describe('validating against a schema', () => {
  it.each<[string, StandardSchemaV1, unknown, SchemaViolationWhere]>([
    [
      'names the path of each field that fails',
      z.object({ id: z.string(), address: z.object({ zip: z.string() }) }),
      { id: 1, address: { zip: 2 } },
      { kind: 'paths', paths: ['id', 'address.zip'] },
    ],
    [
      'names a path once however many issues it has',
      z.object({
        name: z
          .string()
          .min(3)
          .regex(/^[A-Z]/),
      }),
      { name: 'a' },
      { kind: 'paths', paths: ['name'] },
    ],
    [
      'names the value as a whole with the empty path',
      z.object({ name: z.string() }),
      'Ana',
      { kind: 'paths', paths: [''] },
    ],
    [
      'writes a key of a record that is not a field name as *, because it may be the value refused',
      z.object({ friends: z.record(z.email(), z.number()), list: z.array(z.string()) }),
      { friends: { [REFUSED_VALUE]: 'one' }, list: ['a', 2] },
      { kind: 'paths', paths: ['friends.*', 'list.1'] },
    ],
    [
      'says the validator threw, without what it threw',
      throwingValidator,
      { name: REFUSED_VALUE },
      { kind: 'validator-threw' },
    ],
  ])('%s', async (_, schema, value, where) => {
    const violation = (await validateAgainstSchema(TYPE, schema, value))._unsafeUnwrapErr();
    expect(violation.where).toEqual(where);
    expect(JSON.stringify(violation.where)).not.toContain(REFUSED_VALUE);
  });

  it('keeps what the validator said for the application that validates', async () => {
    const violation = (
      await validateAgainstSchema(TYPE, personChangedQuotingTheValue, {
        id: 'ana',
        name: [REFUSED_VALUE],
      })
    )._unsafeUnwrapErr();
    expect(violation.issues).toEqual([`name: ["${REFUSED_VALUE}"] is not a name`]);
    expect(violation.where).toEqual({ kind: 'paths', paths: ['name'] });
  });
});

describe('describing a schema violation', () => {
  it.each<[SchemaViolationWhere, string]>([
    [
      { kind: 'paths', paths: ['email', 'address.zip'] },
      `${TYPE} does not satisfy its schema at email, address.zip`,
    ],
    [
      { kind: 'paths', paths: [''] },
      `${TYPE} does not satisfy its schema at (the value as a whole)`,
    ],
    [{ kind: 'paths', paths: [] }, `${TYPE} does not satisfy its schema`],
    [{ kind: 'validator-threw' }, `${TYPE} could not be validated: its validator threw`],
  ])('%j reads %s', (where, description) => {
    expect(describeSchemaViolation(TYPE, where)).toBe(description);
  });
});
