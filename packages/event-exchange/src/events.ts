import { Result, err, ok } from 'neverthrow';
import { isApplicationName, isEventTypeName, isUuidV4 } from './names.js';

/**
 * An event as the library keeps it: in the publisher's log, and in a subscriber's inbox.
 * `data` is the whole state of the aggregate `subject` at `subjectVersion` (a deletion
 * carries the id and the version).
 */
export interface LoggedEvent {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject: string;
  readonly subjectVersion: number;
  readonly time: Date;
  readonly position: number;
  readonly traceparent: string;
  readonly data: unknown;
}

/** The most events one delivery carries: the publisher sends no more, the subscriber accepts no more. */
export const MAX_BATCH_SIZE = 100;

/** CloudEvents 1.0 in JSON, with the three extensions this library adds. */
export interface EventEnvelope {
  readonly specversion: '1.0';
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject: string;
  readonly time: string;
  readonly datacontenttype: 'application/json';
  readonly data: unknown;
  readonly position: number;
  readonly subjectversion: number;
  readonly traceparent: string;
}

/** ISO 8601, UTC, with exactly three fractional digits. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

export function formatInstant(instant: Date): string {
  return instant.toISOString();
}

export function parseInstant(text: unknown): Date | undefined {
  if (typeof text !== 'string' || !INSTANT.test(text)) return undefined;
  const instant = new Date(text);
  return Number.isNaN(instant.getTime()) ? undefined : instant;
}

export function isTraceparent(value: string): boolean {
  return TRACEPARENT.test(value) && !/^00-0{32}-/.test(value) && !/-0{16}-..$/.test(value);
}

export function toEnvelope(event: LoggedEvent): EventEnvelope {
  return {
    specversion: '1.0',
    id: event.id,
    source: event.source,
    type: event.type,
    subject: event.subject,
    time: formatInstant(event.time),
    datacontenttype: 'application/json',
    data: event.data,
    position: event.position,
    subjectversion: event.subjectVersion,
    traceparent: event.traceparent,
  };
}

export type InvalidEnvelope = { readonly kind: 'invalid-envelope'; readonly problem: string };

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The one door every event that arrives goes through: it checks the envelope and turns
 * it back into a {@link LoggedEvent}. Its `data` is still unknown here; the subscriber
 * validates it against the publisher's schema next.
 */
export function parseEnvelope(value: unknown): Result<LoggedEvent, InvalidEnvelope> {
  const invalid = (problem: string) =>
    err<LoggedEvent, InvalidEnvelope>({ kind: 'invalid-envelope', problem });
  if (!isRecord(value)) return invalid('an event is not a JSON object');
  if (value['specversion'] !== '1.0') return invalid('specversion is not 1.0');
  const {
    id,
    source,
    type,
    subject,
    time,
    datacontenttype,
    position,
    subjectversion,
    traceparent,
  } = value;
  if (typeof id !== 'string' || !isUuidV4(id)) return invalid('id is not a UUIDv4');
  if (typeof source !== 'string' || !isApplicationName(source))
    return invalid('source is not an application name');
  if (typeof type !== 'string' || !isEventTypeName(type))
    return invalid('type is not an event type with its major version');
  if (typeof subject !== 'string' || subject === '') return invalid('subject is missing');
  const instant = parseInstant(time);
  if (instant === undefined) return invalid('time is not UTC ISO 8601 with milliseconds');
  if (datacontenttype !== 'application/json')
    return invalid('datacontenttype is not application/json');
  if (!('data' in value)) return invalid('data is missing');
  if (!isPositiveInteger(position)) return invalid('position is not a positive integer');
  if (!isPositiveInteger(subjectversion))
    return invalid('subjectversion is not a positive integer');
  if (typeof traceparent !== 'string' || !isTraceparent(traceparent))
    return invalid('traceparent is not W3C Trace Context');
  return ok({
    id,
    source,
    type,
    subject,
    subjectVersion: subjectversion,
    time: instant,
    position,
    traceparent,
    data: value['data'],
  });
}
