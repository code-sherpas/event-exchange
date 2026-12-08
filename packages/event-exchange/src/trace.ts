import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { ROOT_CONTEXT, TraceFlags, context, isSpanContextValid, trace } from '@opentelemetry/api';

/*
 * The correlation id of an event is its W3C Trace Context `traceparent`. Recording takes
 * the trace in course, from OpenTelemetry when the application configures it, or from
 * the event being processed when it does not; otherwise it starts one. Processing an
 * event continues its trace, so the events its handler records inherit it.
 */

const traceOfTheEventBeingProcessed = new AsyncLocalStorage<string>();

function newTraceparent(): string {
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
}

function format(traceId: string, spanId: string, flags: number): string {
  return `00-${traceId}-${spanId}-${flags.toString(16).padStart(2, '0')}`;
}

/** The traceparent of the operation in course, or a new one. */
export function currentTraceparent(): string {
  const span = trace.getSpan(context.active());
  const spanContext = span?.spanContext();
  if (spanContext !== undefined && isSpanContextValid(spanContext)) {
    return format(spanContext.traceId, spanContext.spanId, spanContext.traceFlags);
  }
  return traceOfTheEventBeingProcessed.getStore() ?? newTraceparent();
}

/** Runs `work` inside the trace of `traceparent`, for OpenTelemetry and for the library. */
export function continueTrace<T>(traceparent: string, work: () => T): T {
  const [, traceId = '', spanId = '', flags = '01'] = traceparent.split('-');
  const remote = trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16) & TraceFlags.SAMPLED,
    isRemote: true,
  });
  return traceOfTheEventBeingProcessed.run(traceparent, () => context.with(remote, work));
}
