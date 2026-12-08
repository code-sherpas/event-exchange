/**
 * An application is named as Application Type Names says: `<product>-<type>`, lowercase
 * kebab-case, such as `identity-web-service`.
 */
const APPLICATION_NAME = /^[a-z0-9]+(-[a-z0-9]+)+$/;

/** An event type carries its major version: `user.changed.v1`, `user-profile.changed.v2`. */
const EVENT_TYPE = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+\.v[1-9][0-9]*$/;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isApplicationName(value: string): boolean {
  return APPLICATION_NAME.test(value);
}

export function isEventTypeName(value: string): boolean {
  return EVENT_TYPE.test(value);
}

export function isUuidV4(value: string): boolean {
  return UUID_V4.test(value);
}

/** Two declarations of the same set of types, compared without regard to order. */
export function sameTypes(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((type, index) => type === b[index]);
}
