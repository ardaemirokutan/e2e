/**
 * The OTLP JSON encoding of an AI trace: hex ids, nanosecond times as decimal
 * strings, enums as numbers, typed attribute values. Hand-encoded because the
 * document is small and fixed, and an exporter dependency would buy nothing.
 */

import { packageVersion } from './package-version.ts';

export const SPAN_KIND_INTERNAL = 1;
export const SPAN_KIND_CLIENT = 3;
const STATUS_UNSET = 0;
const STATUS_ERROR = 2;

export type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly boolValue: boolean }
  | { readonly arrayValue: { readonly values: OtlpAnyValue[] } };

interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAnyValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: OtlpKeyValue[];
  readonly status: { readonly code: number; readonly message?: string };
}

/** The on-disk document: an OTLP `TracesData`, which is also the body of an OTLP/HTTP trace export. */
export interface AiTraceDocument {
  readonly resourceSpans: [
    {
      readonly resource: { readonly attributes: OtlpKeyValue[] };
      readonly scopeSpans: [
        { readonly scope: { readonly name: string; readonly version: string }; readonly spans: OtlpSpan[] },
      ];
    },
  ];
}

/**
 * JSON content its producer already redacted value by value. Redacting the
 * finished text again could replace a number with a marker and leave invalid
 * JSON.
 */
export interface RedactedJson {
  readonly json: string;
}

/** An attribute to record; an absent value records nothing. */
export type SpanAttribute = readonly [
  key: string,
  value: string | number | boolean | readonly string[] | RedactedJson | undefined,
];

export interface SpanFailure {
  /** A low-cardinality error class, the convention's `error.type`. */
  readonly type: string;
  readonly message: string;
}

export interface SpanInput {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly kind: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: readonly SpanAttribute[];
  readonly failure: SpanFailure | undefined;
}

/** Encodes one span, passing every string it writes through `redact`. */
export function encodeSpan(input: SpanInput, redact: (text: string) => string): OtlpSpan {
  const attributes: readonly SpanAttribute[] = [...input.attributes, ['error.type', input.failure?.type]];
  return {
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId === undefined ? {} : { parentSpanId: input.parentSpanId }),
    name: redact(input.name),
    kind: input.kind,
    startTimeUnixNano: unixNano(input.startMs),
    endTimeUnixNano: unixNano(Math.max(input.startMs, input.endMs)),
    attributes: attributes.flatMap(([key, value]) =>
      value === undefined ? [] : [{ key, value: encodeValue(value, redact) }]),
    status: input.failure === undefined
      ? { code: STATUS_UNSET }
      : { code: STATUS_ERROR, message: redact(input.failure.message) },
  };
}

/** The document to write, spans in start order whatever order they finished in. */
export function traceDocument(spans: readonly OtlpSpan[]): AiTraceDocument {
  const start = (span: OtlpSpan): bigint => BigInt(span.startTimeUnixNano);
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'e2e' } }] },
        scopeSpans: [
          {
            scope: { name: '@e2e-dev/core', version: packageVersion(import.meta.url, '../../package.json', '0.0.0') },
            spans: spans.toSorted((a, b) => (start(a) < start(b) ? -1 : start(a) > start(b) ? 1 : 0)),
          },
        ],
      },
    ],
  };
}

function encodeValue(value: NonNullable<SpanAttribute[1]>, redact: (text: string) => string): OtlpAnyValue {
  if (typeof value === 'string') return { stringValue: redact(value) };
  if (typeof value === 'boolean') return { boolValue: value };
  // `intValue` is an int64; a larger count goes as a double.
  if (typeof value === 'number') return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if ('json' in value) return { stringValue: value.json };
  return { arrayValue: { values: value.map((entry) => ({ stringValue: redact(entry) })) } };
}

function unixNano(ms: number): string {
  return `${String(Math.round(ms))}000000`;
}
