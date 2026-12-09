import { ResultAsync, errAsync, okAsync } from 'neverthrow';

/**
 * The Standard Schema v1 interface (https://standardschema.dev), copied as its
 * specification asks so that no dependency is needed. Zod, Valibot and ArkType
 * implement it, so a publisher's events package can use any of them.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export declare namespace StandardSchemaV1 {
  type Result<Output> = SuccessResult<Output> | FailureResult;
  interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }
  interface FailureResult {
    readonly issues: ReadonlyArray<Issue>;
  }
  interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
  }
  type InferOutput<Schema extends StandardSchemaV1> = NonNullable<
    Schema['~standard']['types']
  >['output'];
}

/**
 * Where a value fails its schema, without what the validator said about it: the paths of the
 * fields, or that the validator threw. A validator may write the value it refused into its
 * messages, so what the library sends to another application, keeps as a last error or reports
 * carries this, never the messages.
 */
export type SchemaViolationWhere =
  /** One path per field that fails, its keys joined by dots; `''` is the value as a whole. */
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'validator-threw' };

export type SchemaViolation = {
  readonly kind: 'schema-violation';
  readonly type: string;
  /**
   * What the validator said, as `path: message`. Its messages may quote the value it refused:
   * they are for the application that validates, and the library never sends nor reports them.
   */
  readonly issues: readonly string[];
  /** Where it fails, without the validator's messages: what crosses and what is reported. */
  readonly where: SchemaViolationWhere;
};

function segmentsOf(issue: StandardSchemaV1.Issue): readonly string[] {
  return (issue.path ?? []).map((segment) =>
    String(typeof segment === 'object' ? segment.key : segment),
  );
}

function describeIssue(issue: StandardSchemaV1.Issue): string {
  const path = segmentsOf(issue).join('.');
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

/** A field's name, as code names it, or a position in a list. */
const FIELD_NAME = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|\d+)$/;

/**
 * A segment of a path is a field's name or a position, unless it is a key of the value itself —
 * a record keyed by email — which can be the value refused: such a key is written `*`.
 */
function withoutDataKeys(segment: string): string {
  return FIELD_NAME.test(segment) ? segment : '*';
}

/** Each path once, in the order the validator gave them, with no key that may be data. */
function pathsOf(issues: ReadonlyArray<StandardSchemaV1.Issue>): readonly string[] {
  return [...new Set(issues.map((issue) => segmentsOf(issue).map(withoutDataKeys).join('.')))];
}

function toViolation(type: string, error: unknown): SchemaViolation {
  return {
    kind: 'schema-violation',
    type,
    issues: [`the validator threw: ${error instanceof Error ? error.message : String(error)}`],
    where: { kind: 'validator-threw' },
  };
}

function describePath(path: string): string {
  return path === '' ? '(the value as a whole)' : path;
}

/** Where it fails, as words: `does not satisfy its schema at email, address.zip`. */
export function describeWhereItFails(where: SchemaViolationWhere): string {
  switch (where.kind) {
    case 'paths':
      return where.paths.length === 0
        ? 'does not satisfy its schema'
        : `does not satisfy its schema at ${where.paths.map(describePath).join(', ')}`;
    case 'validator-threw':
      return 'could not be validated: its validator threw';
  }
}

/**
 * What a schema violation is called where it crosses to another application, is kept as a last
 * error or is reported: the type and where it fails — `user.changed.v1 does not satisfy its
 * schema at email, address.zip` — never what the validator said.
 */
export function describeSchemaViolation(type: string, where: SchemaViolationWhere): string {
  return `${type} ${describeWhereItFails(where)}`;
}

/** Validates `value` against the schema of `type`, the one door data goes through. */
export function validateAgainstSchema<Output>(
  type: string,
  schema: StandardSchemaV1<unknown, Output>,
  value: unknown,
): ResultAsync<Output, SchemaViolation> {
  const runValidator = ResultAsync.fromThrowable(
    async () => schema['~standard'].validate(value),
    (error) => toViolation(type, error),
  );
  return runValidator().andThen((result) =>
    result.issues === undefined
      ? okAsync(result.value)
      : errAsync<Output, SchemaViolation>({
          kind: 'schema-violation',
          type,
          issues: result.issues.map(describeIssue),
          where: { kind: 'paths', paths: pathsOf(result.issues) },
        }),
  );
}
