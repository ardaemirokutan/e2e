import type { OtlpAnyValue, OtlpSpan } from '@e2e-dev/core/lib/internal/ai-trace-otlp';

function plain(value: OtlpAnyValue): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('boolValue' in value) return value.boolValue;
  return value.arrayValue.values.map(plain);
}

/** A span's OTLP attributes as a plain object. */
export function attributesOf(span: OtlpSpan): Record<string, unknown> {
  return Object.fromEntries(span.attributes.map(({ key, value }) => [key, plain(value)]));
}

/** A content attribute, which a span carries as a JSON string, parsed. */
export function jsonAttribute(span: OtlpSpan, key: string): unknown {
  const value = attributesOf(span)[key];
  if (typeof value !== 'string') throw new Error(`span ${span.name} has no ${key}`);
  return JSON.parse(value) as unknown;
}

export function spanMs(span: OtlpSpan): number {
  return Number((BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1_000_000n);
}
