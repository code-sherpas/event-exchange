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

export type SchemaViolation = {
  readonly kind: 'schema-violation';
  readonly type: string;
  readonly issues: readonly string[];
};

function describeIssue(issue: StandardSchemaV1.Issue): string {
  const path = (issue.path ?? [])
    .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
    .join('.');
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

function toViolation(type: string, error: unknown): SchemaViolation {
  return {
    kind: 'schema-violation',
    type,
    issues: [`the validator threw: ${error instanceof Error ? error.message : String(error)}`],
  };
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
        }),
  );
}
